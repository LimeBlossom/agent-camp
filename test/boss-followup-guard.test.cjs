'use strict';
/**
 * Boss unfiled follow-up Stop-hook guard across providers (Codex, Antigravity).
 * Tests-first suite for camp-boss-stop-unfiled-followup.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: {
    Notification: class {
      show() {}
      static isSupported() { return false; }
    }
  }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const CONFIG = { notifications: false };

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-followup-'));
}

function writeTranscript(dir, entries) {
  const p = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return p;
}

const agyUser = (content, step_index) => ({ type: 'USER_INPUT', status: 'DONE', step_index, content });
const agyReply = (content, step_index, tool_calls) => ({
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  step_index,
  content,
  ...(tool_calls ? { tool_calls } : {})
});
const codex = (type, payload, turn_id = 'turn-current') => ({
  type: 'response_item',
  payload: { type, ...payload, turn_id }
});

async function setupFloor(t, { agentId = 'god', provider = 'codex', tasks = [] } = {}) {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({
    id: agentId,
    name: agentId === 'god' ? 'Boss' : 'Grookey',
    isGod: agentId === 'god',
    provider,
    cwd: home
  });
  hive.setUserConfigHome(home);
  hive.installAgyHooks();
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks }), 'utf8');
  const server = new HookServer(hive, () => null, () => CONFIG);
  return { home, hive, server };
}

function runShim(shimPath, args, { env, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [shimPath, ...args], {
      env: { ...process.env, ...env }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(stdin));
  });
}

// Each Stop check below is a separate Boss turn; a new prompt resets the
// one-continuation counter that HookServer keeps per agent.
function newTurn(server) {
  return server.handle({ hook_event_name: 'UserPromptSubmit', agent_id: 'god', session_id: 's-turn', prompt: 'next' });
}

const REPRO_REPLY =
  "Camp Helper returned `You've hit your weekly limit`. " +
  'Proposed follow-up: add provider-aware routing so Camp Helper falls back to Codex when Claude is exhausted.';

test('Codex Boss reporting concrete Camp defect and follow-up without filing is blocked through HookServer and cth-hook.cjs', async (t) => {
  const { home, hive, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  server.start();
  t.after(() => server.stop());

  const transcriptPath = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check why Camp Helper failed' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);

  // Direct HookServer check
  const res = await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-codex-1',
    transcript_path: transcriptPath,
    last_assistant_message: REPRO_REPLY
  });
  assert.equal(res.decision, 'block');
  assert.match(res.reason || '', /create_card|patch_card|task-create/i);

  // Provider response adapter: cth-hook.cjs
  await newTurn(server);
  const shimOut = await runShim(path.join(hive.root(), 'bin', 'cth-hook.cjs'), [], {
    env: { AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() },
    stdin: {
      hook_event_name: 'Stop',
      session_id: 's-codex-1',
      transcript_path: transcriptPath,
      last_assistant_message: REPRO_REPLY
    }
  });
  assert.equal(shimOut.status, 0);
  const parsed = JSON.parse(shimOut.stdout);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason || '', /create_card|patch_card|task-create/i);
});

test('Agy Boss reporting concrete Camp defect and follow-up without filing is blocked through HookServer and agy-hook.cjs', async (t) => {
  const { home, hive, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  server.start();
  t.after(() => server.stop());

  const transcriptPath = writeTranscript(home, [
    agyUser('check why Camp Helper failed', 1),
    agyReply(REPRO_REPLY, 2)
  ]);

  // Provider response adapter: agy-hook.cjs translates block -> decision: 'continue' + reason
  const shimOut = await runShim(path.join(hive.root(), 'bin', 'agy-hook.cjs'), ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() },
    stdin: {
      conversationId: 's-agy-1',
      transcriptPath,
      lastAssistantMessage: REPRO_REPLY,
      continuationActive: false
    }
  });
  assert.equal(shimOut.status, 0);
  const parsed = JSON.parse(shimOut.stdout);
  assert.equal(parsed.decision, 'continue');
  assert.match(parsed.reason || '', /create_card|patch_card|task-create/i);
});

test('Re-entry via stop_hook_active (Codex) and continuationActive (Agy) allows cleanly without loop', async (t) => {
  const { home, hive, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  server.start();
  t.after(() => server.stop());

  const codexTranscript = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check why Camp Helper failed' }] }),
    codex('agent_message', { text: REPRO_REPLY })
  ]);

  const codexReentry = await runShim(path.join(hive.root(), 'bin', 'cth-hook.cjs'), [], {
    env: { AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() },
    stdin: {
      hook_event_name: 'Stop',
      session_id: 's-codex-reentry',
      transcript_path: codexTranscript,
      stop_hook_active: true
    }
  });
  assert.equal(codexReentry.status, 0);
  assert.deepEqual(JSON.parse(codexReentry.stdout), {});

  const agyTranscript = writeTranscript(home, [
    agyUser('check why Camp Helper failed', 1),
    agyReply(REPRO_REPLY, 2)
  ]);
  const agyReentry = await runShim(path.join(hive.root(), 'bin', 'agy-hook.cjs'), ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() },
    stdin: {
      conversationId: 's-agy-reentry',
      transcriptPath: agyTranscript,
      continuationActive: true
    }
  });
  assert.equal(agyReentry.status, 0);
  assert.equal(agyReentry.stdout, '');
});

test('Successful create_card or patch_card in current turn allows Stop on Codex and Agy', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });

  const codexFiled = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check Camp Helper' }] }),
    codex('function_call', {
      name: 'mcp__camp__create_card',
      call_id: 'call-create-1',
      arguments: JSON.stringify({
        id: 'camp-helper-provider-fallback',
        title: 'Route Camp Helper around exhausted providers',
        assignee: 'grookey-muh33iy6',
        project: 'PokeCamp'
      })
    }),
    codex('function_call_output', { call_id: 'call-create-1', output: '{"ok":true,"id":"camp-helper-provider-fallback"}' }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  assert.deepEqual(await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-filed-codex',
    transcript_path: codexFiled
  }), {});

  const agyFiled = writeTranscript(home, [
    agyUser('check Camp Helper', 1),
    agyReply('', 2, [{
      name: 'mcp_camp_create_card',
      args: { id: 'camp-helper-provider-fallback', title: 'Route Camp Helper', assignee: 'grookey-muh33iy6', project: 'PokeCamp' }
    }]),
    { type: 'GENERIC', status: 'DONE', step_index: 3, content: '{"ok":true}' },
    agyReply(REPRO_REPLY, 4)
  ]);
  assert.deepEqual(await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'antigravity',
    session_id: 's-filed-agy',
    transcript_path: agyFiled
  }), {});

  const { home: patchHome, server: patchServer } = await setupFloor(t, {
    tasks: [{ id: 'camp-helper-provider-fallback', status: 'todo' }]
  });
  for (const [patch, expected] of [
    [{ description: 'Add provider-aware routing for Camp Helper.' }, undefined],
    [{ status: 'done' }, 'block']
  ]) {
    const transcriptPath = writeTranscript(patchHome, [
      codex('message', { role: 'user', content: 'check Camp Helper' }),
      codex('function_call', {
        name: 'mcp__camp__patch_card',
        call_id: 'call-patch',
        arguments: JSON.stringify({ id: 'camp-helper-provider-fallback', ...patch })
      }),
      codex('function_call_output', {
        call_id: 'call-patch',
        output: [{ type: 'text', text: '{"ok":true,"cardId":"camp-helper-provider-fallback"}' }]
      }),
      codex('message', { role: 'assistant', content: REPRO_REPLY })
    ]);
    const res = await patchServer.handle({
      hook_event_name: 'Stop',
      agent_id: 'god',
      provider: 'codex',
      session_id: 's-patch',
      transcript_path: transcriptPath
    });
    assert.equal(res.decision, expected);
  }
});

test('Referencing an existing open card in tasks.json allows Stop, but referencing a done card does not', async (t) => {
  const { home, server } = await setupFloor(t, {
    agentId: 'god',
    provider: 'codex',
    tasks: [
      { id: 'camp-helper-provider-fallback', status: 'todo' },
      { id: 'camp-old-closed-card', status: 'done' }
    ]
  });

  const openRefReply =
    "Camp Helper returned `You've hit your weekly limit`. " +
    'Follow-up provider-aware routing is tracked on `camp-helper-provider-fallback`.';
  const openTranscript = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'status' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: openRefReply }] })
  ]);
  assert.deepEqual(await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-open-ref',
    transcript_path: openTranscript
  }), {});

  const doneRefReply =
    "Camp Helper returned `You've hit your weekly limit` (earlier `camp-old-closed-card` was merged). " +
    'Proposed follow-up: add provider-aware routing for Camp Helper.';
  const doneTranscript = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'status' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: doneRefReply }] })
  ]);
  const doneRes = await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-done-ref',
    transcript_path: doneTranscript
  });
  assert.equal(doneRes.decision, 'block');
});

test('Failed create_card or earlier-turn card creation does not satisfy the follow-up guard', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });

  const failedFiling = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check Camp Helper' }] }),
    codex('function_call', {
      name: 'mcp__camp__create_card',
      call_id: 'call-fail',
      arguments: JSON.stringify({ id: 'camp-helper-provider-fallback', title: 'Route' })
    }),
    codex('function_call_output', { call_id: 'call-fail', output: '{"ok":false,"error":"project required"}' }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  const failRes = await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-fail-filing',
    transcript_path: failedFiling
  });
  assert.equal(failRes.decision, 'block');

  await newTurn(server);
  const earlierTurnFiling = writeTranscript(home, [
    codex('function_call', {
      name: 'mcp__camp__create_card',
      call_id: 'call-old',
      arguments: JSON.stringify({ id: 'other-card', title: 'Other' })
    }, 'turn-old'),
    codex('function_call_output', { call_id: 'call-old', output: '{"ok":true}' }, 'turn-old'),
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check Camp Helper' }] }, 'turn-current'),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] }, 'turn-current')
  ]);
  const oldRes = await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-old-filing',
    transcript_path: earlierTurnFiling
  });
  assert.equal(oldRes.decision, 'block');
});

test('Plain informational replies and user limits on task scope are preserved without blocking', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });

  const informationalReplies = [
    "Camp Helper returned `You've hit your weekly limit`. Weekly quota resets at 12:00 CST.",
    'All 21 tests in `test/boss-askme-guard.test.cjs` passed on `lime/local`.',
    'The Stop hook reads the current turn transcript and returns a block reason when a question has no ASK ME card.',
    'Grookey is idle on Gemini 4 Hydrogen (Medium) with 28% context used.',
    'If Camp Helper failed, the next step is to retry the tool.',
    'Example reply:\n> ' + REPRO_REPLY
  ];

  for (const [i, text] of informationalReplies.entries()) {
    const transcriptPath = writeTranscript(home, [
      codex('message', { role: 'user', content: [{ type: 'input_text', text: 'status' }] }),
      codex('message', { role: 'assistant', content: [{ type: 'output_text', text }] })
    ]);
    assert.deepEqual(
      await server.handle({
        hook_event_name: 'Stop',
        agent_id: 'god',
        provider: 'codex',
        session_id: `s-info-${i}`,
        transcript_path: transcriptPath
      }),
      {},
      `Informational reply ${i} should not block`
    );
  }

  // User explicitly limits scope to report-only / no card
  const scopedTranscript = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'Report only: do not file a card yet.' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  assert.deepEqual(await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-scoped',
    transcript_path: scopedTranscript
  }), {});
});

test('ASK ME guard is preserved and non-Boss agents are unaffected', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });

  const askTranscript = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'status' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Want me to open a card for this?' }] })
  ]);
  const askRes = await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-askme',
    transcript_path: askTranscript
  });
  assert.equal(askRes.decision, 'block');
  assert.match(askRes.reason || '', /ASK ME/i);

  const workerFloor = await setupFloor(t, { agentId: 'grookey-x', provider: 'codex' });
  const workerTranscript = writeTranscript(workerFloor.home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'status' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  assert.deepEqual(await workerFloor.server.handle({
    hook_event_name: 'Stop',
    agent_id: 'grookey-x',
    provider: 'codex',
    session_id: 's-worker',
    transcript_path: workerTranscript
  }), {});
});

const REVIEW_PROMPT = "Review Turtwig's attempts at making progress.  It looks like it hasn't been able to.";
const ACTUAL_USER_PROMPT = "Looks like there's a function that you have that only uses claude, and it never checks if claude is usable.  Is it possible for the camp helper to use other providers?";
// The original reply included two machine-local source links, omitted here.
const ACTUAL_ASSISTANT_REPLY = [
  "Yes. Camp Helper can support other providers, but the current implementation always launches `claude -p`. It picks the first Claude model in the agent’s configured list at session startup and passes that model to the helper. Each call uses that fixed choice without checking current quota or trying a fallback. That’s why my helper call during the Turtwig review hit Claude’s weekly limit and stopped there.",
  "I’d keep the existing tool callable and have it ask Camp to select a provider **on each call**. Camp already tracks provider availability for agent launches. The helper could use that information to skip exhausted providers, fall back if a launch is rejected, and report which provider ran. Each provider would need a headless adapter that preserves the helper’s file-edit restrictions and the difference between `read` and `run` modes.",
  "Codex headless is a candidate for the first fallback. That would be a separate Camp-launched process, with Codex’s built-in subagents still disabled."
].join('\n\n');
const HELPER_FAILURE = {"content":[{"type":"text","text":"You've hit your weekly limit · resets Dec 4, 3pm (America/Chicago)"}],"isError":true};

test('Actual 16:39:26Z missed Camp Helper weekly-limit turn is blocked on Codex and Agy (with structured tool failure)', async (t) => {
  // Codex recorded the helper result through functions.wait in the prior turn.
  const codexFloor = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  codexFloor.server.start();
  t.after(() => codexFloor.server.stop());

  const codexTranscript = writeTranscript(codexFloor.home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: REVIEW_PROMPT }] }, 'turn-review'),
    codex('function_call', { call_id: 'call-wait', name: 'wait' }, 'turn-review'),
    codex('function_call_output', {
      call_id: 'call-wait',
      output: [
        { type: 'input_text', text: "Script completed\nWall time 0.0 seconds\nOutput:\n" },
        { type: 'input_text', text: JSON.stringify(HELPER_FAILURE) }
      ]
    }, 'turn-review'),
    codex('message', { role: 'user', content: [{ type: 'input_text', text: ACTUAL_USER_PROMPT }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: ACTUAL_ASSISTANT_REPLY }] })
  ]);

  const codexShim = await runShim(path.join(codexFloor.hive.root(), 'bin', 'cth-hook.cjs'), [], {
    env: { AGENT_ID: 'god', HIVE_SOCK: codexFloor.hive.sockPath() },
    stdin: {
      hook_event_name: 'Stop',
      agent_id: 'god',
      provider: 'codex',
      session_id: 's-codex-163926',
      stop_hook_active: false,
      transcript_path: codexTranscript,
      last_assistant_message: ACTUAL_ASSISTANT_REPLY
    }
  });
  assert.equal(codexShim.status, 0, codexShim.stderr);
  const codexOut = JSON.parse(codexShim.stdout.trim());
  assert.equal(codexOut.decision, 'block');
  assert.match(codexOut.reason || '', /create_card|patch_card/i);

  // The representative Agy transcript preserves the prompt boundary and error.
  const agyFloor = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  agyFloor.server.start();
  t.after(() => agyFloor.server.stop());

  const agyTranscript = writeTranscript(agyFloor.home, [
    agyUser(REVIEW_PROMPT, 1),
    agyReply('', 2, [{ id: 'agy-helper-1', name: 'mcp_camp_helper_claude_helper', args: { task: 'review Turtwig', mode: 'read' } }]),
    {
      type: 'GENERIC',
      status: 'DONE',
      step_index: 3,
      content: JSON.stringify(HELPER_FAILURE)
    },
    agyUser(ACTUAL_USER_PROMPT, 4),
    agyReply(ACTUAL_ASSISTANT_REPLY, 5)
  ]);

  const agyShim = await runShim(path.join(agyFloor.hive.root(), 'bin', 'agy-hook.cjs'), ['Stop'], {
    env: { AGENT_ID: 'god', HIVE_SOCK: agyFloor.hive.sockPath() },
    stdin: {
      conversationId: 's-agy-163926',
      transcriptPath: agyTranscript,
      lastAssistantMessage: ACTUAL_ASSISTANT_REPLY,
      continuationActive: false
    }
  });
  assert.equal(agyShim.status, 0, agyShim.stderr);
  const agyOut = JSON.parse(agyShim.stdout);
  assert.equal(agyOut.decision, 'continue');
  assert.match(agyOut.reason || '', /create_card|patch_card/i);

  assert.deepEqual(await codexFloor.server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-info-only-163926',
    transcript_path: codexTranscript,
    last_assistant_message: ACTUAL_ASSISTANT_REPLY.split('\n\n')[0]
  }), {});

  // An explicit report-only scope takes precedence over the proposal.
  const reportOnlyTranscript = writeTranscript(codexFloor.home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'Report only, do not file a card: ' + ACTUAL_USER_PROMPT }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: ACTUAL_ASSISTANT_REPLY }] })
  ]);
  assert.deepEqual(await codexFloor.server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-report-only-163926',
    transcript_path: reportOnlyTranscript,
    last_assistant_message: ACTUAL_ASSISTANT_REPLY
  }), {});
});

test('Agy call_mcp_tool wrapping of a Camp card write satisfies the follow-up guard; other servers do not', async (t) => {
  const cases = [
    ['camp', 'create_card', { id: 'camp-helper-provider-fallback', title: 'Route Camp Helper' }, true],
    ['camp', 'create_card', JSON.stringify({ id: 'camp-helper-provider-fallback', title: 'Route Camp Helper' }), true],
    ['camp', 'patch_card', { id: 'camp-helper-provider-fallback', notesAppend: 'Provider-aware routing.' }, true],
    ['other', 'create_card', { id: 'camp-helper-provider-fallback', title: 'Route Camp Helper' }, false],
    ['camp', 'list_cards', {}, false]
  ];
  for (const [ServerName, ToolName, Arguments, filed] of cases) {
    const { home, server } = await setupFloor(t, {
      provider: 'antigravity',
      tasks: [{ id: 'camp-helper-provider-fallback', status: 'todo' }]
    });
    const transcript_path = writeTranscript(home, [
      agyUser('check Camp Helper', 1),
      agyReply('', 2, [{ id: 'wrapped-1', name: 'call_mcp_tool', args: { ServerName, ToolName, Arguments } }]),
      { type: 'GENERIC', status: 'DONE', step_index: 3, content: '{"ok":true}' },
      agyReply(REPRO_REPLY, 4)
    ]);
    const res = await server.handle({
      hook_event_name: 'Stop',
      agent_id: 'god',
      provider: 'antigravity',
      session_id: `s-agy-wrapped-${ServerName}-${ToolName}`,
      transcript_path
    });
    assert.equal(res.decision === 'block', !filed, `${ServerName}/${ToolName} ${JSON.stringify(Arguments)}`);
  }
});

test('Unfiled follow-up block is capped at one continuation when the provider omits the re-entry flag', async (t) => {
  const { home, server } = await setupFloor(t, { provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check why Camp Helper failed' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  const stop = () => server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    provider: 'codex',
    session_id: 's-codex-cap',
    transcript_path,
    last_assistant_message: REPRO_REPLY
  });
  assert.equal((await stop()).decision, 'block');
  assert.deepEqual(await stop(), {});
});
