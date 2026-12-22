'use strict';

// restart_agent: a spawn that lands after the wait window is pending, not "did not start" (card task-20261216124041-803).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { waitForFreshStart } = loadTs('src/main/restartWait.ts');
const { createAgentRestarter } = loadTs('src/main/agentRestart.ts');
const { SpawnStallWatch } = loadTs('src/main/spawnStall.ts');

function fixture(over = {}) {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    timeoutMs: 30000,
    pollMs: 500,
    live: () => false,
    refusal: () => null,
    spawnedSince: () => false,
    spawnInFlight: () => false,
    ...over
  };
}

test('a spawn recorded but not up at the deadline is pending, not an error', async () => {
  const v = await waitForFreshStart(fixture({ spawnedSince: () => true }));
  assert.ok(v && typeof v === 'object' && 'pending' in v, JSON.stringify(v));
});

test('no spawn recorded at the deadline is still an error', async () => {
  const v = await waitForFreshStart(fixture());
  assert.match(v.error, /no spawn was recorded/);
});

test('the session landing late inside the window is up', async () => {
  let t = 0;
  const f = fixture({ now: () => t, sleep: async (ms) => { t += ms; }, live: () => t >= 20000 });
  assert.equal(await waitForFreshStart(f), true);
});

test('a spawn whose PTY exited inside the window is an error, not pending', async () => {
  let t = 0;
  const w = new SpawnStallWatch({ now: () => t, schedule: () => () => {}, isLive: () => true, saveEvidence: () => '', log() {}, restart() {}, mailBoss() {} });
  w.spawned('a', 'p1', 'c', 1000);
  const f = fixture({ now: () => t, sleep: async (ms) => { t += ms; if (t === 5000) w.exited('a', 'p1'); }, spawnedSince: (s) => w.spawnedSince('a', s) });
  const v = await waitForFreshStart(f);
  assert.ok(v.error, JSON.stringify(v));
});

test('a late exit of an older PTY keeps the newer spawn pending', () => {
  const w = new SpawnStallWatch({ now: () => 100, schedule: () => () => {}, isLive: () => true, saveEvidence: () => '', log() {}, restart() {}, mailBoss() {} });
  w.spawned('a', 'old', 'c', 1000);
  w.spawned('a', 'new', 'c', 1000);
  w.exited('a', 'old');
  assert.equal(w.spawnedSince('a', 100), true);
  w.exited('a', 'new');
  assert.equal(w.spawnedSince('a', 100), false);
});

test('spawnedSince sees a spawn after SessionStart cleared the watch, and not an older one', () => {
  let now = 100;
  const w = new SpawnStallWatch({ now: () => now, schedule: () => () => {}, isLive: () => true, saveEvidence: () => '', log() {}, restart() {}, mailBoss() {} });
  w.spawned('a', 'p1', 'c', 1000);
  w.sessionStarted('a');
  assert.equal(w.spawnedSince('a', 100), true);
  assert.equal(w.spawnedSince('a', 101), false);
  assert.equal(w.spawnedSince('b', 0), false);
});

test('restart_agent reports ok with a pending warning and still logs the restart', async () => {
  const OLD = { provider: 'antigravity', model: 'gemini-3-pro' };
  const NEXT = { provider: 'codex', model: 'gpt-5.4' };
  const logs = [];
  const r = createAgentRestarter({
    now: () => 1_800_000_000_000,
    bossId: () => 'chief',
    recentActivityMs: () => 5 * 60_000,
    agent: (id) => id === 'worker' ? { id, isGod: false, current: OLD, ladder: [OLD, NEXT], live: true, lastActivityAt: 0 } : id === 'chief' ? { id, isGod: true, current: OLD, ladder: [OLD], live: true, lastActivityAt: 0 } : null,
    currentCard: () => ({ id: 'current', status: 'doing', assignee: 'worker', brief: 'b' }),
    choices: () => [OLD, NEXT],
    writeHandoff: async () => {},
    stopTree: async () => true,
    startFresh: async () => ({ pending: 'still starting' }),
    appendLog: (e) => logs.push(e),
    noteCard: () => {}
  }).restart('chief', { agentId: 'worker', reason: 'Silent for three hours' });
  const res = await r;
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.pending, true);
  assert.deepEqual(res.warnings, ['still starting']);
  assert.ok(logs.some((e) => e.kind === 'agent-restart'));
});

test('no PTY at the deadline but the spawn is in flight is pending', async () => {
  const v = await waitForFreshStart(fixture({ spawnInFlight: () => true }));
  assert.ok(v && typeof v === 'object' && 'pending' in v, JSON.stringify(v));
});

test('an in-flight spawn that was refused is an error', async () => {
  let t = 0;
  const f = fixture({ now: () => t, sleep: async (ms) => { t += ms; }, spawnInFlight: () => true, refusal: () => (t >= 10000 ? 'jail refused' : null) });
  assert.equal((await waitForFreshStart(f)).error, 'jail refused');
});
