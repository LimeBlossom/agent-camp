'use strict';
// Card task-20261205084907-1863: Boss Stop guard review fixes (release log limit,
// REPORT_ONLY scoped to the user's own words, plain-text card results count as filed).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

const REPRO_REPLY =
  "Camp Helper returned `You've hit your weekly limit`. " +
  'Proposed follow-up: add provider-aware routing so Camp Helper falls back to Codex when Claude is exhausted.';
const CARD_ID = 'camp-helper-provider-fallback';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-stop-review-'));
}

function writeTranscript(dir, entries) {
  const p = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return p;
}

const codex = (type, payload, turn_id = 'turn-current') => ({ type: 'response_item', payload: { type, ...payload, turn_id } });
const agyUser = (content, step_index) => ({ type: 'USER_INPUT', status: 'DONE', step_index, content });
const agyReply = (content, step_index, tool_calls) => ({
  type: 'PLANNER_RESPONSE', status: 'DONE', step_index, content, ...(tool_calls ? { tool_calls } : {})
});

async function setupFloor(t, { provider = 'codex', tasks = [] } = {}) {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', isGod: true, provider, cwd: home });
  hive.setUserConfigHome(home);
  hive.installAgyHooks();
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks }), 'utf8');
  const server = new HookServer(hive, () => null, () => CONFIG);
  return { home, hive, server };
}

function stopWith(server, transcript_path, provider, session_id, last_assistant_message) {
  return server.handle({
    hook_event_name: 'Stop', agent_id: 'god', provider, session_id, transcript_path,
    ...(last_assistant_message ? { last_assistant_message } : {})
  });
}

// (1) The release warning names the limit of the guard that released.
test('a follow-up block released after one continuation logs a limit of 1, not the ask-guard limit of 3', async (t) => {
  const { home, server } = await setupFloor(t, { provider: 'codex' });
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = warn; });
  const transcript = writeTranscript(home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check why Camp Helper failed' }] }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  assert.equal((await stopWith(server, transcript, 'codex', 's-release-1', REPRO_REPLY)).decision, 'block');
  assert.deepEqual(await stopWith(server, transcript, 'codex', 's-release-1', REPRO_REPLY), {});
  const release = warnings.find((w) => /releasing god/.test(w)) ?? '';
  assert.match(release, /after 1 consecutive/, release);
});

// (2) REPORT_ONLY reads only the user's own words, not pasted or quoted text.
test('report-only words inside pasted, quoted or inbox text do not disable the follow-up guard', async (t) => {
  const prompts = {
    'pasted_content block': 'check why Camp Helper failed\n<pasted_content id="3bae">\nRead-only audit log. No follow-ups needed here.\n</pasted_content id="3bae">',
    'quoted line': 'check why Camp Helper failed\n> Report only, do not file a card for this.',
    'inbox message body': 'check why Camp Helper failed\n{"subject":"review","body":"Read-only review; no new cards please."}'
  };
  for (const [where, text] of Object.entries(prompts)) {
    const { home, server } = await setupFloor(t, { provider: 'codex' });
    const transcript = writeTranscript(home, [
      codex('message', { role: 'user', content: [{ type: 'input_text', text }] }),
      codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
    ]);
    const res = await stopWith(server, transcript, 'codex', `s-scope-${where.replace(/\W/g, '')}`, REPRO_REPLY);
    assert.equal(res.decision, 'block', `${where} must not count as the user's report-only scope`);
  }
});

// (4) A plain-text card write result counts as filed, per provider.
test('a plain-text "Created card" or "Patched card" result counts as filed on Codex, Agy and Claude', async (t) => {
  const plain = `Created card ${CARD_ID}`;
  const patched = `Patched card ${CARD_ID}`;
  const openTask = [{ id: CARD_ID, status: 'todo' }];

  const codexSetup = await setupFloor(t, { provider: 'codex' });
  const codexT = writeTranscript(codexSetup.home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check Camp Helper' }] }),
    codex('function_call', { name: 'mcp__camp__create_card', call_id: 'c-1', arguments: JSON.stringify({ id: CARD_ID, title: 'Route Camp Helper' }) }),
    codex('function_call_output', { call_id: 'c-1', output: plain }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  assert.deepEqual(await stopWith(codexSetup.server, codexT, 'codex', 's-plain-codex', REPRO_REPLY), {}, 'codex plain create');

  const agySetup = await setupFloor(t, { provider: 'antigravity', tasks: openTask });
  const agyT = writeTranscript(agySetup.home, [
    agyUser('check Camp Helper', 1),
    agyReply('', 2, [{ id: 'a-1', name: 'mcp_camp_patch_card', args: { id: CARD_ID, notesAppend: 'Provider routing.' } }]),
    { type: 'GENERIC', status: 'DONE', step_index: 3, content: patched },
    agyReply(REPRO_REPLY, 4)
  ]);
  assert.deepEqual(await stopWith(agySetup.server, agyT, 'antigravity', 's-plain-agy', REPRO_REPLY), {}, 'agy plain patch');

  const claudeSetup = await setupFloor(t, { provider: 'claude', tasks: openTask });
  const claudeT = writeTranscript(claudeSetup.home, [
    { type: 'user', message: { content: 'check Camp Helper' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'cl-1', name: 'mcp__camp__patch_card', input: { id: CARD_ID, notesAppend: 'Provider routing.' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cl-1', content: patched }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: REPRO_REPLY }] } }
  ]);
  assert.deepEqual(await stopWith(claudeSetup.server, claudeT, 'claude', 's-plain-claude', REPRO_REPLY), {}, 'claude plain patch');

  // Negative control: a failed plain-text write is not filed.
  const failedSetup = await setupFloor(t, { provider: 'codex' });
  const failedT = writeTranscript(failedSetup.home, [
    codex('message', { role: 'user', content: [{ type: 'input_text', text: 'check Camp Helper' }] }),
    codex('function_call', { name: 'mcp__camp__create_card', call_id: 'c-2', arguments: JSON.stringify({ id: CARD_ID, title: 'Route Camp Helper' }) }),
    codex('function_call_output', { call_id: 'c-2', output: `Failed to create card ${CARD_ID}` }),
    codex('message', { role: 'assistant', content: [{ type: 'output_text', text: REPRO_REPLY }] })
  ]);
  assert.equal((await stopWith(failedSetup.server, failedT, 'codex', 's-plain-failed', REPRO_REPLY)).decision, 'block', 'failed plain create still blocks');
});
