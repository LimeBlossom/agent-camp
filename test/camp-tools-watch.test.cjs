'use strict';

// Live 2026-12-22/23: after a Camp restart 8 sessions started within 2 s and their camp servers
// missed the CLI's 30 s MCP limit; nothing noticed and the Boss restarted them by hand.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { CampToolsWatch, missingCampServers } = loadTs('src/main/campToolsWatch.ts');

// Shape of the real transcript row (session 336c9029, 2026-12-22T04:57:04Z).
const row = (failed, pending = []) => JSON.stringify({ type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: [], pendingMcpServers: pending, failedMcpServers: failed } });
const TIMEOUTS = row([
  { name: 'blender', errorCode: 'CONNECT_TIMEOUT', error: 'MCP server blender connection timed out after 30000ms' },
  { name: 'camp', errorCode: 'TOOLS_LIST_FAILED' },
  { name: 'camp_helper', errorCode: 'CONNECT_TIMEOUT', error: 'timed out' }
]);
const USER = JSON.stringify({ type: 'user', message: { content: 'You are "Bulbasaur"' } });

function rig(godId = 'god') {
  const s = { text: USER, restarts: [], mails: [], logs: [], reads: 0, restartOk: true };
  const w = new CampToolsWatch({
    read: async () => { s.reads += 1; return s.text; },
    isBoss: (id) => id === godId,
    restart: async (id, reason) => { s.restarts.push({ id, reason }); return s.restartOk; },
    mailBoss: (id, subject, body) => s.mails.push({ id, subject, body }),
    log: (r) => s.logs.push(r)
  });
  const hook = (event, session = 's1', agent = 'bulbasaur') => w.note(agent, event, session, '/t.jsonl');
  return { s, w, hook };
}

test('only camp and camp_helper count, with their error codes', () => {
  assert.deepEqual(missingCampServers([USER, TIMEOUTS].join('\n')).failed, [
    { name: 'camp', errorCode: 'TOOLS_LIST_FAILED' },
    { name: 'camp_helper', errorCode: 'CONNECT_TIMEOUT' }
  ]);
  assert.deepEqual(missingCampServers([USER, row([{ name: 'blender', errorCode: 'CONNECT_TIMEOUT' }])].join('\n')).failed, []);
  assert.deepEqual(missingCampServers('{"broken "failedMcpServers"').failed, []);
  assert.equal(missingCampServers(row([], ['camp'])).pending, true);
});

test('missing tools at the first tool call restart the session once, without a Boss mail', async () => {
  const { s, hook } = rig();
  s.text = [USER, TIMEOUTS].join('\n');
  await hook('PreToolUse');
  await hook('PreToolUse');
  await hook('Stop');
  assert.equal(s.restarts.length, 1);
  assert.equal(s.restarts[0].id, 'bulbasaur');
  assert.equal(s.mails.length, 0);
});

test('a second failure in the restarted session mails the Boss with the error codes and does not restart', async () => {
  const { s, hook } = rig();
  s.text = [USER, TIMEOUTS].join('\n');
  await hook('Stop', 's1');
  await hook('PreToolUse', 's2');
  assert.equal(s.restarts.length, 1);
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0].body, /camp TOOLS_LIST_FAILED/);
  assert.match(s.mails[0].body, /camp_helper CONNECT_TIMEOUT/);
});

test('a session that already ran a tool is never restarted; the Boss is told', async () => {
  const { s, hook } = rig();
  await hook('PreToolUse');
  await hook('PostToolUse');
  s.text = [USER, TIMEOUTS].join('\n');
  await hook('Stop');
  await hook('Stop');
  assert.equal(s.restarts.length, 0);
  assert.equal(s.mails.length, 1);
});

test('a resumed session is judged on what this run wrote, and its earlier tool calls count as work', async () => {
  const done = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } });
  const { s, w } = rig();
  s.text = [USER, TIMEOUTS, done].join('\n') + '\n';
  await w.note('bulbasaur', 'SessionStart', 's1', '/t.jsonl', 'resume');
  await w.note('bulbasaur', 'Stop', 's1', '/t.jsonl');
  assert.equal(s.mails.length + s.restarts.length, 0, 'the record from the earlier run is not this run');
  await w.note('bulbasaur', 'SessionStart', 's1', '/t.jsonl', 'resume');
  s.text += TIMEOUTS + '\n';
  await w.note('bulbasaur', 'PreToolUse', 's1', '/t.jsonl');
  assert.equal(s.restarts.length, 0, 'it has worked before, so it is never restarted');
  assert.equal(s.mails.length, 1);
});

test('a healthy first turn settles the session: no more transcript reads, and the restart budget resets', async () => {
  const { s, hook } = rig();
  s.text = [USER, TIMEOUTS].join('\n');
  await hook('PreToolUse', 's1');
  s.text = USER;
  await hook('Stop', 's2');
  const reads = s.reads;
  await hook('PreToolUse', 's2');
  await hook('Stop', 's2');
  assert.equal(s.reads, reads);
  s.text = [USER, TIMEOUTS].join('\n');
  await hook('PreToolUse', 's3');
  assert.equal(s.restarts.length, 2);
  assert.equal(s.mails.length, 0);
});

test('a server still connecting at Stop is not settled as healthy', async () => {
  const { s, hook } = rig();
  s.text = [USER, row([], ['camp'])].join('\n');
  await hook('Stop');
  s.text = [USER, row([], ['camp']), TIMEOUTS].join('\n');
  await hook('Stop');
  assert.equal(s.restarts.length, 1);
});

test('the Boss session is left to its own health check, and a refused restart mails', async () => {
  const boss = rig('god');
  boss.s.text = TIMEOUTS;
  await boss.hook('PreToolUse', 's1', 'god');
  assert.equal(boss.s.reads, 0);
  const d = rig();
  d.s.text = TIMEOUTS;
  d.s.restartOk = false;
  await d.hook('PreToolUse', 's1', 'pichu');
  await new Promise((r) => setImmediate(r));
  assert.equal(d.s.mails.length, 1);
});

test('the tool call is held and denied while a restart is underway, including parallel calls', async () => {
  const s = { text: [USER, TIMEOUTS].join('\n'), restarts: 0, release: null };
  const w = new CampToolsWatch({
    read: () => new Promise((r) => { s.release = () => r(s.text); }),
    isBoss: () => false,
    restart: () => { s.restarts += 1; return new Promise(() => {}); },
    mailBoss: () => assert.fail('no mail'),
    log: () => {}
  });
  const call = () => w.note('bulbasaur', 'PreToolUse', 's1', '/t.jsonl');
  const first = call();
  const second = call();
  s.release();
  for (const answer of await Promise.all([first, second, call()])) assert.match(answer, /restarting/i);
  assert.equal(s.restarts, 1);
});

test('once a tool call was let through, a later failure mails instead of killing that call', async () => {
  const { s, hook } = rig();
  assert.equal(await hook('PreToolUse'), undefined);
  s.text = [USER, TIMEOUTS].join('\n');
  await hook('Stop');
  assert.equal(s.restarts.length, 0);
  assert.equal(s.mails.length, 1);
});

test('a restart Camp cannot do stops denying tools and mails', async () => {
  const { s, hook } = rig();
  s.text = [USER, TIMEOUTS].join('\n');
  s.restartOk = false;
  await hook('PreToolUse');
  await new Promise((r) => setImmediate(r));
  assert.equal(s.mails.length, 1);
  assert.equal(await hook('PreToolUse'), undefined);
});

test('the hook server answers a PreToolUse only after the gate, with its deny reason', async () => {
  const { HookServer } = loadTs('src/main/hooks.ts');
  const hooks = new HookServer({ isGod: () => false, appendLog() {}, recordSession() {}, noteSession() {}, root: () => null, registry: () => ({ agents: {} }) }, () => null, () => ({ notifications: false }));
  hooks.toolGate = async (agentId, sessionId, path) => (agentId === 'dev1' && sessionId === 's1' && path === '/t.jsonl' ? 'Camp is restarting this session.' : undefined);
  const res = await hooks.handle({ agent_id: 'dev1', hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1', transcript_path: '/t.jsonl' });
  assert.equal(res.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(res.hookSpecificOutput.permissionDecisionReason, 'Camp is restarting this session.');
});
