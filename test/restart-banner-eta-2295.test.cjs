'use strict';
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

/**
 * Card 2295 (2239 step 2): the pending-restart banner shows the ETA of the long job holding it.
 *
 * Where Camp can learn a running job's ETA (step 1):
 *  - A Unity broker run: its start plus its timeoutSec. The broker kills the run at that timeout,
 *    so the hold ends by then at the latest.
 *  - An open shell call with a declared timeout (Claude Bash `timeout`, Codex `timeout_ms`):
 *    the call returns at that timeout, so the hold ends by then. A retrain run in the foreground
 *    gets its ETA this way; Camp has no other channel for a training run's budget, and one run in
 *    the background is not a tool call, so it holds nothing (2239) and needs no ETA.
 *  - The REPL tool's `timeout` is not a bound (time inside awaited calls is not counted): no ETA.
 *
 * Banner: "Shutdown waits on <agent>: <job>, about <time> CST." for each holder with an ETA,
 * then the usual "N agents still working: ..." for the rest. A Unity run wins over the shell call
 * that waits on it. Times render in the configured zone (default America/Chicago).
 */

delete process.env.CAMP_CONFIG_PATH;

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { RestartPending, ToolCallTracker, floorWork, restartPendingLines } = loadTs('src/main/restartPending.ts');
const { restartPendingStatus } = loadTs('src/shared/restartPendingStatus.ts');

const HOUR_MS = 3_600_000;
/** 15:00 CST */
const UNITY_START_MS = Date.parse('2026-12-07T21:00:00Z');
/** 16:00 CST */
const RETRAIN_START_MS = Date.parse('2026-12-07T22:00:00Z');
const RETRAIN_BUDGET_MS = 5 * HOUR_MS;
const base = { bossId: 'chief', agents: { bulba: {}, char: {}, chief: {} }, tasks: [], maintenance: [] };
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

/** A fake long job: a foreground retrain under a REPL call, its shell call declaring a 5 h timeout. */
function fakeRetrain() {
  const calls = new ToolCallTracker();
  calls.note('bulba', 'PreToolUse', 'REPL', RETRAIN_START_MS - 1_000, {});
  calls.note('bulba', 'PreToolUse', 'Bash', RETRAIN_START_MS, { detail: 'Retrain the policy', timeoutMs: RETRAIN_BUDGET_MS });
  return calls;
}

test('an open shell call with a declared timeout names its job and when it ends', () => {
  const calls = fakeRetrain();
  assert.deepEqual(calls.calls(RETRAIN_START_MS + 59_000), [{
    agentId: 'bulba', tools: ['REPL', 'Bash'], openMs: 60_000, job: 'Retrain the policy', endsAtMs: RETRAIN_START_MS + RETRAIN_BUDGET_MS
  }]);
  calls.note('bulba', 'PostToolUse', 'Bash', RETRAIN_START_MS + 60_000);
  assert.deepEqual(calls.calls(RETRAIN_START_MS + 60_000), [{ agentId: 'bulba', tools: ['REPL'], openMs: 61_000 }], 'the timed call closed: no ETA left');
});

test('of several timed calls the latest end is the ETA; a call with no description is named by its tool', () => {
  const calls = new ToolCallTracker();
  calls.note('bulba', 'PreToolUse', 'Bash', RETRAIN_START_MS, { timeoutMs: 2 * HOUR_MS });
  calls.note('bulba', 'PreToolUse', 'Bash', RETRAIN_START_MS, { detail: 'Short check', timeoutMs: HOUR_MS });
  const [call] = calls.calls(RETRAIN_START_MS);
  assert.equal(call.job, 'Bash');
  assert.equal(call.endsAtMs, RETRAIN_START_MS + 2 * HOUR_MS);
});

test('a fake retrain holding the restart shows "Shutdown waits on <agent>: <job>, about <time> CST"', () => {
  const work = floorWork({ ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 600_000, outputQuietMs: 1_000 }], inToolCall: fakeRetrain().calls(RETRAIN_START_MS + 59_000) });
  assert.equal(work.working.length, 1);
  assert.equal(work.working[0].job, 'Retrain the policy');
  assert.equal(work.working[0].eta, '21:00 CST');
  assert.equal(restartPendingStatus({ working: work.working, kind: 'shutdown' }), 'Shutdown waits on bulba: Retrain the policy, about 21:00 CST.');
});

test('a Unity run in flight gives its start plus timeout as the ETA, over the shell call waiting on it', () => {
  const inToolCall = [{ agentId: 'bulba', tools: ['Bash'], openMs: 60_000, job: 'Wait on Unity', endsAtMs: UNITY_START_MS + 9 * HOUR_MS }];
  const unityRuns = [{ agentId: 'bulba', id: 'bulba/req-7', startedMs: UNITY_START_MS, timeoutSec: 3600 }];
  const work = floorWork({ ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 0 }], inToolCall, unityRuns });
  assert.equal(work.working[0].job, 'Unity run bulba/req-7');
  assert.equal(work.working[0].eta, '16:00 CST');
  assert.equal(restartPendingStatus({ working: work.working, kind: 'shutdown' }), 'Shutdown waits on bulba: Unity run bulba/req-7, about 16:00 CST.');
});

test('an agent waiting on its Unity run with no open call shows the run ETA', () => {
  const unityRuns = [{ agentId: 'bulba', id: 'bulba/req-7', startedMs: UNITY_START_MS, timeoutSec: 1800 }];
  const work = floorWork({ ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 600_000 }], inToolCall: [], unityRuns });
  assert.equal(work.working[0].why, 'waiting on Unity');
  assert.equal(work.working[0].eta, '15:30 CST');
});

test('a hold with no known end keeps the old wording and carries no ETA keys', () => {
  const inToolCall = [{ agentId: 'bulba', tools: ['Bash'], openMs: 60_000 }];
  const work = floorWork({ ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 0 }], inToolCall, unityRuns: [{ agentId: 'char', id: 'char/r1' }] });
  assert.deepEqual(work.working, [{ agentId: 'bulba', cards: [], why: 'in a tool call', detail: 'Bash, open 1m' }]);
  assert.equal(restartPendingStatus({ working: work.working, kind: 'shutdown' }), '1 agent still working: bulba in a tool call (Bash, open 1m)');
});

test('a mixed floor lists the timed holders first, then whoever else is still working', () => {
  const working = [
    { agentId: 'bulba', cards: [], why: 'in a tool call', detail: 'Bash, open 1m', job: 'Retrain the policy', eta: '21:00 CST' },
    { agentId: 'char', cards: [], why: 'mid-turn', detail: 'quiet 5s' },
    { agentId: 'sqrt', cards: [], why: 'waiting on Unity', detail: 'run sqrt/r2', job: 'Unity run sqrt/r2', eta: '16:00 CST' }
  ];
  assert.equal(restartPendingStatus({ working, kind: 'shutdown' }),
    'Shutdown waits on bulba: Retrain the policy, about 21:00 CST; sqrt: Unity run sqrt/r2, about 16:00 CST. 1 agent still working: char mid-turn (quiet 5s)');
});

test('a pending shutdown says the shutdown waits', () => {
  const working = [{ agentId: 'bulba', cards: [], job: 'Retrain the policy', eta: '21:00 CST' }];
  assert.equal(restartPendingStatus({ working, kind: 'shutdown' }), 'Shutdown waits on bulba: Retrain the policy, about 21:00 CST.');
});

test('the published switch carries the ETA to the banner file and the floor tool', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-eta-'));
  t.after(() => rmTree(root));
  const seen = [];
  const sw = new RestartPending({
    root: () => root, fire: () => ({ ok: true }), released: () => {}, mailBoss: () => {}, log: () => {},
    changed: (s) => seen.push(s && JSON.parse(JSON.stringify(s))), now: () => new Date('2026-12-07T22:01:00Z')
  });
  const work = floorWork({ ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 600_000, outputQuietMs: 1_000 }], inToolCall: fakeRetrain().calls(RETRAIN_START_MS + 59_000) });
  assert.equal(sw.set('chief', [], work, 'shutdown').ok, true);
  assert.equal(sw.state().firedAt, undefined, 'the retrain holds the restart');
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'restart-pending.json'), 'utf8'));
  assert.equal(onDisk.working[0].eta, '21:00 CST');
  assert.equal(seen.at(-1).working[0].job, 'Retrain the policy');
  assert.equal(restartPendingLines(onDisk)[1], 'Shutdown waits on bulba: Retrain the policy, about 21:00 CST.');
});

test('the Unity broker reports when each active run started', () => {
  const { UnityBroker } = loadTs('src/main/unityBroker.ts');
  const broker = new UnityBroker(withFixedMemory({ hiveRoot: () => null, agent: () => null, notify: () => {}, log: () => {} }));
  broker.runInfo.set('/p', { id: 'bulba/req-7', agentId: 'bulba', startedMs: UNITY_START_MS, timeoutSec: 3600 });
  const [run] = broker.activeRuns();
  assert.equal(run.startedMs, UNITY_START_MS);
  assert.equal(run.timeoutSec, 3600);
});

test('the hook server hands main the call detail and declared timeout of a shell call only', async (t) => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const { HookServer } = loadTs('src/main/hooks.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-eta-hooks-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'bulba', name: 'Bulba', provider: 'claude', cwd: home });
  const seen = [];
  const server = new HookServer(hive, () => null, () => ({ notifications: false }), undefined, undefined,
    (agentId, event, _m, _s, _sid, _l, tool, call) => seen.push({ event, tool, call }));
  const fire = (p) => server.handle({ agent_id: 'bulba', session_id: 's1', ...p });
  await fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true', description: 'Retrain the policy', timeout: RETRAIN_BUDGET_MS } });
  await fire({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'true', timeout_ms: HOUR_MS } });
  await fire({ hook_event_name: 'PreToolUse', tool_name: 'REPL', tool_input: { code: '1', timeout: 600_000 } });
  await fire({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'true', timeout: RETRAIN_BUDGET_MS } });
  assert.deepEqual(seen[0].call, { detail: 'Retrain the policy', timeoutMs: RETRAIN_BUDGET_MS });
  assert.equal(seen[1].call?.timeoutMs, HOUR_MS);
  assert.equal(seen[2].call?.timeoutMs, undefined, 'a REPL script timeout is not a bound');
  assert.equal(seen[3].call, undefined, 'only a call opening carries it');
});

test('main passes each call to the tracker and the floor gets the broker run start', () => {
  const src = indexSource();
  assert.match(src, /toolCalls\.note\(agentId, event, tool, .*\bcall\);/);
  assert.match(read('src/main/hooks.ts'), /this\.onEvent\?\.\([^;]*p\.tool_name, [^;]*\)/);
  assert.match(read('src/renderer/src/components/RestartPendingBanner.tsx'), /restartPendingStatus\(state\)/);
});
