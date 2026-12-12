'use strict';
/**
 * Boss ASK ME Stop-hook guard across providers (Antigravity, Codex, Claude).
 * Mirrors ~/.claude/hooks/boss-askme-guard.test.py for HookServer + agy-hook.cjs.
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-askme-'));
}

function writeTranscript(dir, entries) {
  const p = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return p;
}

const prompt = (t) => ({ type: 'user', message: { role: 'user', content: t } });
const say = (t) => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
const tool = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name, input }] } });
const result = () => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } });
const agyUser = (content, step_index) => ({ type: 'USER_INPUT', status: 'DONE', step_index, content });
const agyReply = (content, step_index, tool_calls) => ({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index, content, ...(tool_calls ? { tool_calls } : {}) });
const codex = (type, payload, turn_id = 'turn-current') => ({ type: 'response_item', payload: { type, ...payload, turn_id } });

async function setupFloor(t, { agentId = 'god', provider = 'antigravity', tasks = [] } = {}) {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({
    id: agentId,
    name: agentId === 'god' ? 'Boss' : 'Bulbasaur',
    isGod: agentId === 'god',
    provider,
    cwd: home
  });
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks }), 'utf8');
  const server = new HookServer(hive, () => null, () => CONFIG);
  return { home, hive, server };
}

test('plain question without ASK ME card is blocked for Boss (antigravity)', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  const transcript_path = writeTranscript(home, [prompt('go'), say('Which boards do you want?')]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path });
  assert.equal(res.decision, 'block');
  assert.match(res.reason || '', /ASK ME/i);
});

test('phrase ask without ASK ME card is blocked for Boss (codex)', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    prompt('go'),
    say('Tell me which of these you want turned into work.')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path });
  assert.equal(res.decision, 'block');
});

test('real Antigravity transcript content blocks an uncared question', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  const transcript_path = writeTranscript(home, [agyUser('continue', 3), agyReply('Which boards do you want?', 4)]);
  assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'antigravity', session_id: 's1', transcript_path })).decision, 'block');
});

test('real Codex rollout messages block an uncared question and include the final assistant message', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'continue' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Which boards should I use?' }] })
  ]);
  assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'codex', session_id: 's1', transcript_path })).decision, 'block');
});

test('Codex agent_message rollout records are parsed as assistant text', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'continue' }] }),
    codex('agent_message', { text: 'Which boards should I use?' })
  ]);
  assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'codex', session_id: 's1', transcript_path })).decision, 'block');
});

test('real Claude transcript still blocks an uncared question', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'claude' });
  const transcript_path = writeTranscript(home, [prompt('continue'), say('Which boards should I use?')]);
  assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'claude', session_id: 's1', transcript_path })).decision, 'block');
});

test('successful card write must be in the current turn', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    codex('function_call', { name: 'mcp__camp__ask_lime', call_id: 'old', arguments: JSON.stringify({ kind: 'decision', question_md: 'Which?' }) }, 'turn-old'),
    codex('function_call_output', { call_id: 'old', output: '{"ok":true}' }, 'turn-old'),
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'new prompt' }] }, 'turn-current'),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Which boards do you want?' }] }, 'turn-current')
  ]);
  assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'codex', session_id: 's1', transcript_path })).decision, 'block');
});

test('failed ask_lime and create_card tool results do not count as carded asks', async (t) => {
  for (const [name, args] of [
    ['mcp__camp__ask_lime', { kind: 'decision', question_md: 'Which?' }],
    ['mcp__camp__create_card', { question_md: 'Which?' }]
  ]) {
    const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
    const id = name.endsWith('ask_lime') ? 'ask' : 'create';
    const transcript_path = writeTranscript(home, [
      codex('function_call', { name, call_id: id, arguments: JSON.stringify(args) }),
      codex('function_call_output', { call_id: id, output: '{"ok":false,"error":"rejected"}' }),
      codex('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Which boards do you want?' }] })
    ]);
    assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'codex', session_id: 's1', transcript_path })).decision, 'block', name);
    rmTree(home);
  }
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'claude' });
  const transcript_path = writeTranscript(home, [
    prompt('continue'),
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'failed-ask', name: 'mcp__camp__ask_lime', input: { kind: 'decision', question_md: 'Which?' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'failed-ask', is_error: true, content: 'rejected' }] } },
    say('Which boards do you want?')
  ]);
  assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'claude', session_id: 's1', transcript_path })).decision, 'block');
});

test('a Claude MCP text block reporting a failed ask does not count as carded', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'claude' });
  const transcript_path = writeTranscript(home, [
    prompt('continue'),
    tool('mcp__camp__ask_lime', { kind: 'decision', question_md: 'Which boards?' }),
    { type: 'user', message: { content: [{
      type: 'tool_result',
      tool_use_id: 'tool-1',
      content: [{ type: 'text', text: '{"ok":false}' }]
    }] } },
    say('Which boards do you want?')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'claude', session_id: 's1', transcript_path });
  assert.equal(res.decision, 'block');
});

test('a plain-text Codex tool error does not count as a carded ask', async (t) => {
  const { home, server } = await setupFloor(t, { provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    codex('function_call', { name: 'mcp__camp__ask_lime', call_id: 'ask', arguments: JSON.stringify({ kind: 'decision', question_md: 'Which boards?' }) }),
    codex('function_call_output', { call_id: 'ask', output: 'Error: rejected' }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Which boards do you want?' }] })
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'codex', session_id: 's1', transcript_path });
  assert.equal(res.decision, 'block');
});

test('a plain-text Claude MCP error block does not count as a carded ask', async (t) => {
  const { home, server } = await setupFloor(t, { provider: 'claude' });
  const transcript_path = writeTranscript(home, [
    prompt('continue'),
    tool('mcp__camp__ask_lime', { kind: 'decision', question_md: 'Which boards?' }),
    { type: 'user', message: { content: [{
      type: 'tool_result',
      tool_use_id: 'tool-1',
      content: [{ type: 'text', text: 'Error: question_md is required' }]
    }] } },
    say('Which boards do you want?')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'claude', session_id: 's1', transcript_path });
  assert.equal(res.decision, 'block');
});

test('a successful Antigravity tool result can mention an earlier validation error', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  const transcript_path = writeTranscript(home, [
    agyUser('continue', 1),
    agyReply('Which boards do you want?', 2, [{ name: 'mcp__camp__create_card', args: { question_md: 'Which boards?' } }]),
    { type: 'GENERIC', status: 'DONE', step_index: 3, content: 'Card created; earlier validation error cleared' }
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'antigravity', session_id: 's1', transcript_path });
  assert.deepEqual(res, {});
});

test('ask_lime result calls and incomplete asks do not count; patch_card decisions do', async (t) => {
  for (const args of [{ kind: 'result', question_md: 'Which?' }, {}]) {
    const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
    const transcript_path = writeTranscript(home, [
      codex('function_call', { name: 'mcp__camp__ask_lime', call_id: 'ask', arguments: JSON.stringify(args) }),
      codex('function_call_output', { call_id: 'ask', output: '{"ok":true}' }),
      codex('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Which boards do you want?' }] })
    ]);
    assert.equal((await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'codex', session_id: 's1', transcript_path })).decision, 'block');
    rmTree(home);
  }
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  const transcript_path = writeTranscript(home, [
    agyUser('continue', 1),
    agyReply('Which boards do you want?', 2, [{ name: 'mcp__camp__patch_card', args: { id: 'card-x', humanQAAppend: { q: '**Which?**' } } }]),
    { type: 'GENERIC', status: 'DONE', step_index: 3, content: '{"ok":true}' }
  ]);
  assert.deepEqual(await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'antigravity', session_id: 's1', transcript_path }), {});
});

test('question carded this turn via ask_lime passes', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  const transcript_path = writeTranscript(home, [
    prompt('go'),
    tool('mcp__camp__ask_lime', { kind: 'question', question: 'Which boards?' }),
    result(),
    say('Which boards do you want?')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path });
  assert.deepEqual(res, {});
});

test('question carded this turn via create_card with question_md passes', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    prompt('go'),
    tool('mcp__camp__create_card', { id: 'ruling-x', question_md: 'Which?' }),
    result(),
    say('Which boards do you want?')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path });
  assert.deepEqual(res, {});
});

test('pointer to existing open ASK ME card in tasks.json passes', async (t) => {
  const { home, server } = await setupFloor(t, {
    agentId: 'god',
    provider: 'antigravity',
    tasks: [{ id: 'ruling-small-board-repeat', status: 'blocked', humanQA: [{ q: 'Which?' }] }]
  });
  const transcript_path = writeTranscript(home, [
    prompt('go'),
    say('Still waiting on your picks on the `ruling-small-board-repeat` card?')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path });
  assert.deepEqual(res, {});
});

test('declarative queue-safeguard recommendation stops for its missing ASK ME decision', async (t) => {
  const { home, server } = await setupFloor(t, {
    agentId: 'god', provider: 'codex',
    tasks: [{ id: 'camp-serial-queue-admission', status: 'todo' }]
  });
  const transcript_path = writeTranscript(home, [
    prompt('How do we prevent another missed handoff?'),
    say('I recommend adding a queue safeguard that holds new routine Camp work until the current serial slot is released. I created `camp-serial-queue-admission` to implement it.')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path });
  assert.equal(res.decision, 'block');
  assert.match(res.reason || '', /ASK ME/i);
  assert.deepEqual(await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path }), {});
});

test('a recommendation and question on one line allow only one Stop continuation', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'codex' });
  const transcript_path = writeTranscript(home, [
    prompt('How do we prevent another missed handoff?'),
    say('I recommend adding the queue safeguard. Should I proceed?')
  ]);
  const stop = () => server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'codex', session_id: 's1', transcript_path });
  const first = await stop();
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /ASK ME/);
  assert.equal(first.reason.match(/I recommend adding the queue safeguard/g)?.length, 1);
  assert.deepEqual(await stop(), {});
});

test('a recommendation naming an existing card without humanQA is blocked', async (t) => {
  const { home, server } = await setupFloor(t, {
    agentId: 'god', provider: 'claude',
    tasks: [{ id: 'queue-admission-guard', status: 'todo' }]
  });
  const transcript_path = writeTranscript(home, [
    prompt('What should change?'),
    say('Recommendation: add a queue-admission guard to `queue-admission-guard` before admitting routine code.')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', session_id: 's1', transcript_path });
  assert.equal(res.decision, 'block');
  assert.match(res.reason || '', /ASK ME/i);
});

test('routine reports and recommendations with a relevant open decision remain unblocked', async (t) => {
  const cases = [
    { text: 'The queue safeguard recommendation is merged and the serial slot is clear.', tasks: [] },
    { text: 'I recommend adding a queue guard; see `queue-admission-guard` for Lime’s decision.', tasks: [{ id: 'queue-admission-guard', status: 'blocked', humanQA: [{ q: 'Add this guard?', answers: 'yes_no' }] }] },
    { text: 'I recommend adding a queue guard. Should I proceed on `queue-admission-guard`?', tasks: [{ id: 'queue-admission-guard', status: 'blocked', humanQA: [{ q: 'Add this guard?', answers: 'yes_no' }] }] }
  ];
  for (const { text, tasks } of cases) {
    const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity', tasks });
    const transcript_path = writeTranscript(home, [agyUser('status', 1), agyReply(text, 2)]);
    const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'antigravity', session_id: 's1', transcript_path });
    assert.notEqual(res?.decision, 'block', text);
  }
});

test('stop_hook_active prevents infinite Stop loop', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  const transcript_path = writeTranscript(home, [prompt('go'), say('Which?')]);
  const res = await server.handle({
    hook_event_name: 'Stop',
    agent_id: 'god',
    session_id: 's1',
    transcript_path,
    stop_hook_active: true
  });
  assert.deepEqual(res, {});
});

test('non-god agents are unaffected by Boss ASK ME guard', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'bulbasaur-x', provider: 'antigravity' });
  const transcript_path = writeTranscript(home, [prompt('go'), say('Which boards do you want?')]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'bulbasaur-x', session_id: 's1', transcript_path });
  assert.deepEqual(res, {});
});

test('agy-hook.cjs and real HookServer block a Stop from an Antigravity transcript', async (t) => {
  const { home, hive } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  hive.setUserConfigHome(home);
  hive.installAgyHooks();
  const shimPath = path.join(hive.root(), 'bin', 'agy-hook.cjs');
  assert.ok(fs.existsSync(shimPath), 'agy-hook.cjs should be installed');

  const server = new HookServer(hive, () => null, () => CONFIG);
  server.start();
  t.after(() => server.stop());
  const transcriptPath = writeTranscript(home, [agyUser('continue', 1), agyReply('Which boards do you want?', 2)]);

  const run = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [shimPath, 'Stop'], {
      env: { ...process.env, AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() }
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
    child.stdin.end(JSON.stringify({ conversationId: 's1', transcriptPath }));
  });
  assert.equal(run.status, 0);
  const out = JSON.parse(run.stdout);
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /ASK ME/i);
});

test('agy-hook.cjs Stop blocks terminal question without ask_lime and allows continuationActive, carded ask_lime decision, create_card question_md, and non-question reply', async (t) => {
  const { home, hive } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  hive.setUserConfigHome(home);
  hive.installAgyHooks();
  const shimPath = path.join(hive.root(), 'bin', 'agy-hook.cjs');

  const server = new HookServer(hive, () => null, () => CONFIG);
  server.start();
  t.after(() => server.stop());

  const runStop = (stdinObj) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [shimPath, 'Stop'], {
      env: { ...process.env, AGENT_ID: 'god', HIVE_SOCK: hive.sockPath() }
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
    child.stdin.end(JSON.stringify(stdinObj));
  });

  // 1. Uncarded terminal question ("Want me to open a PokeCamp card...") must return decision: 'continue'
  const uncardedPath = writeTranscript(home, [
    agyUser('check status', 1),
    agyReply('Want me to open a PokeCamp card for this?', 2)
  ]);
  const blocked = await runStop({ conversationId: 's-agy-1', transcriptPath: uncardedPath, continuationActive: false });
  assert.equal(blocked.status, 0);
  const blockedOut = JSON.parse(blocked.stdout);
  assert.equal(blockedOut.decision, 'continue');
  assert.match(blockedOut.reason || '', /ASK ME/i);

  // 2. continuationActive: true (agy's Stop re-entry signal) must allow cleanly
  const reentry = await runStop({ conversationId: 's-agy-1', transcriptPath: uncardedPath, continuationActive: true });
  assert.equal(reentry.status, 0);
  assert.equal(reentry.stdout, '');

  // 3. Negative: ask_lime kind "decision" (including unprefixed / agy stringified args) in same turn allows stop
  const askLimePath = writeTranscript(home, [
    agyUser('check status', 1),
    agyReply('', 2, [{ name: 'ask_lime', args: { kind: '"decision"', question_md: '"Open a PokeCamp card?"' } }]),
    { type: 'GENERIC', status: 'DONE', step_index: 3, content: '{"ok":true}' },
    agyReply('Want me to open a PokeCamp card for this?', 4)
  ]);
  const askLimeRes = await runStop({ conversationId: 's-agy-2', transcriptPath: askLimePath, continuationActive: false });
  assert.equal(askLimeRes.status, 0);
  assert.equal(askLimeRes.stdout, '');

  // 4. Negative: create_card with question_md in same turn allows stop
  const createCardPath = writeTranscript(home, [
    agyUser('check status', 1),
    agyReply('', 2, [{ name: 'mcp_camp_create_card', args: { id: 'ruling-x', question_md: 'Open a PokeCamp card?' } }]),
    { type: 'GENERIC', status: 'DONE', step_index: 3, content: '{"ok":true}' },
    agyReply('Want me to open a PokeCamp card for this?', 4)
  ]);
  const createCardRes = await runStop({ conversationId: 's-agy-3', transcriptPath: createCardPath, continuationActive: false });
  assert.equal(createCardRes.status, 0);
  assert.equal(createCardRes.stdout, '');

  // 5. Negative: non-question reply allows stop
  const nonQuestionPath = writeTranscript(home, [
    agyUser('check status', 1),
    agyReply('Merged `camp-x` onto `lime/local` and updated the board.', 2)
  ]);
  const nonQuestionRes = await runStop({ conversationId: 's-agy-4', transcriptPath: nonQuestionPath, continuationActive: false });
  assert.equal(nonQuestionRes.status, 0);
  assert.equal(nonQuestionRes.stdout, '');
});

test('non-string or JSON-empty-container question_md, question, and humanQAAppend do not count as carded asks', async (t) => {
  const { home, server } = await setupFloor(t, { agentId: 'god', provider: 'antigravity' });
  const cases = [
    ['mcp_camp_create_card', { id: 'card-1', question_md: '[]' }],
    ['mcp_camp_create_card', { id: 'card-2', question_md: '{}' }],
    ['mcp_camp_create_card', { id: 'card-3', question_md: '   ' }],
    ['ask_lime', { question_md: '[]' }],
    ['ask_lime', { question: '[]' }],
    ['mcp_camp_patch_card', { id: 'card-4', humanQAAppend: '[]' }],
    ['mcp_camp_patch_card', { id: 'card-5', humanQAAppend: {} }]
  ];
  for (const [idx, [name, args]] of cases.entries()) {
    const transcriptPath = writeTranscript(home, [
      agyUser('continue', 1),
      agyReply('', 2, [{ name, args }]),
      { type: 'GENERIC', status: 'DONE', step_index: 3, content: '{"ok":true}' },
      agyReply('Which boards do you want?', 4)
    ]);
    // A tool event resets the consecutive-block loop-breaker between cases.
    await server.handle({ hook_event_name: 'PostToolUse', agent_id: 'god', session_id: 's-empty', tool_name: 'Read', tool_input: {} });
    const res = await server.handle({
      hook_event_name: 'Stop',
      agent_id: 'god',
      session_id: 's-empty',
      transcript_path: transcriptPath,
      last_assistant_message: 'Which boards do you want?'
    });
    assert.equal(res?.decision, 'block', `case ${idx} (${name} ${JSON.stringify(args)}) must still block`);
  }
});

test('agy call_mcp_tool wrapping camp ask tools counts as carded; other servers do not', async (t) => {
  const cases = [
    ['camp', 'ask_lime', { kind: 'decision', question_md: 'Which?' }, true],
    ['camp', 'ask_human', { question_md: 'Which?' }, true],
    ['camp', 'create_card', JSON.stringify({ question_md: 'Which?' }), true],
    ['camp', 'patch_card', { id: 'x', humanQAAppend: { q: '**Which?**' } }, true],
    ['other', 'ask_lime', { kind: 'decision', question_md: 'Which?' }, false],
    ['camp', 'list_cards', { question_md: 'Which?' }, false]
  ];
  for (const [ServerName, ToolName, Arguments, ok] of cases) {
    const { home, server } = await setupFloor(t);
    const transcript_path = writeTranscript(home, [
      agyUser('go', 0),
      agyReply('Which boards do you want?', 2, [{ id: 'c1', name: 'call_mcp_tool', args: { ServerName, ToolName, Arguments } }]),
      { type: 'GENERIC', status: 'DONE', step_index: 3, content: 'ok' }
    ]);
    const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'antigravity', session_id: 's1', transcript_path });
    assert.equal(res.decision === 'block', !ok, `${ServerName}/${ToolName}`);
  }
});

test('fallback reply only considers the latest assistant message in the turn', async (t) => {
  const { home, server } = await setupFloor(t, { provider: 'claude' });
  const transcript_path = writeTranscript(home, [
    prompt('go'),
    say('Which boards do you want?'),
    say('Done, nothing further.')
  ]);
  const res = await server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'claude', session_id: 's1', transcript_path });
  assert.notEqual(res.decision, 'block');
});

test('Boss ask guard loop-breaker releases after repeated blocks and resets on events', async (t) => {
  const { home, server } = await setupFloor(t, { provider: 'claude' });
  const transcript_path = writeTranscript(home, [prompt('go'), say('Which boards do you want?')]);
  const stop = () => server.handle({ hook_event_name: 'Stop', agent_id: 'god', provider: 'claude', session_id: 's1', transcript_path });
  for (let i = 0; i < 3; i++) assert.equal((await stop()).decision, 'block');
  assert.notEqual((await stop()).decision, 'block');
  assert.equal((await stop()).decision, 'block');
  await server.handle({ hook_event_name: 'UserPromptSubmit', agent_id: 'god', provider: 'claude', session_id: 's1', prompt: 'hi' });
  for (let i = 0; i < 3; i++) assert.equal((await stop()).decision, 'block');
  await server.handle({ hook_event_name: 'PostToolUse', agent_id: 'god', provider: 'claude', session_id: 's1', tool_name: 'Read', tool_input: {} });
  for (let i = 0; i < 3; i++) assert.equal((await stop()).decision, 'block');
});
