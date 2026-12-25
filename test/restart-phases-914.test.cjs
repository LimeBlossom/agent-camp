'use strict';

/**
 * Card task-20261224124135-914: a restart waits for the running gate first (phase 'gate'), then for merges, builds and
 * spawns already under way ('settle'), and only then holds turns for the wrap-up and the tool drain ('tools').
 * Two restarts on 12-24 waited 25 minutes with every turn held, then cut the gate they had waited for.
 *
 * Contract: createCampRestarts(deps) in src/main/campRestartRequest.ts owns one request at a time.
 *   request(by, { force }) -> { ok, phase, joined? }   complete() runs when the wrap-up ends   cancel(by, reason)   current()
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { rig, turn, turns, until, GATE } = require('../test-support/camp-restart-request-914.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { gateRunOutsideQueue } = loadTs('src/main/suiteLaneRuns.ts');
const { beginCampActivity } = loadTs('src/main/campActivity.ts');
const { handleCampMcpCall } = loadTs('src/main/campTools.ts');
const resume = loadTs('src/main/restartResume.ts');
const { RestartResumer, DRAIN_CAP_MS, DRAIN_POLL_MS } = resume;
const MIN = 60_000;
/** Longer than any lane's own bound. */
const LONG_GATE_MS = 100 * MIN;

const assertFree = (s) => {
  assert.equal(s.holds, 0, 'the lanes are free');
  assert.equal(s.markers, 0, 'the restart marker is gone');
  assert.equal(s.turnsHeld, false, 'turns are free');
};

/** The real lanes: a gate run in flight, and the holds a restart takes on them. */
function onRealLanes(over = {}) {
  const hive = new HiveManager(() => '/fake/home');
  const r = rig({ gate: () => hive.batchGateRun, hold: () => hive.holdGateDrain('restart'), release: () => hive.releaseGateDrain('restart'), ...over });
  return { ...r, hive };
}

test('turns are free with no restart pending', () => {
  const { s, restarts } = rig();
  assert.equal(restarts.current(), null);
  assertFree(s);
  assert.deepEqual(s.wraps, []);
});

test('a restart requested during a running gate leaves turns free until the gate ends, then holds them', async () => {
  const { s, restarts } = rig();
  s.gate = GATE;
  const asked = await restarts.request('chief', {});
  assert.equal(asked.ok, true);
  assert.equal(asked.phase, 'gate');
  await until(() => s.holds === 1);
  await turns();
  assert.equal(restarts.current().phase, 'gate');
  assert.deepEqual(s.wraps, [], 'the wrap-up holds turns, so it must not start during the gate');
  assert.equal(s.markers, 0, 'the marker refuses merges, so it must not be taken during the gate');
  s.gate = null;
  await until(() => s.wraps.length === 1);
  assert.equal(restarts.current().phase, 'tools');
  assert.deepEqual(s.order, ['hold', 'marker', 'wrap-up']);
  assert.deepEqual(s.published.filter((p, i, all) => p !== all[i - 1]), ['gate', 'settle', 'tools']);
});

test('a restart past 25 minutes does not cut the gate', async () => {
  const { s, restarts } = rig();
  s.gate = GATE;
  await restarts.request('chief', {});
  await until(() => s.holds === 1);
  s.now = LONG_GATE_MS;
  await turns();
  assert.deepEqual(s.wraps, []);
  assert.equal(restarts.current().phase, 'gate');
  s.gate = null;
  await until(() => s.wraps.length === 1);
});

test('the gate wait of the restart drain has no cap and nothing to cut with', async () => {
  let now = 0;
  let cuts = 0;
  const resumer = new RestartResumer({
    root: () => null, bossId: () => null, live: () => [], openCalls: () => [], unityAgents: () => [], log: () => {},
    batchGate: () => (now < LONG_GATE_MS ? GATE : null), cutGate: () => { cuts++; }, now: () => now, sleep: async (ms) => { now += ms; }
  });
  const waited = await resumer.waitGate(() => false);
  assert.equal(waited.gateWaitMs, LONG_GATE_MS);
  assert.equal(cuts, 0);
  assert.equal(resume.DRAIN_GATE_CAP_MS, undefined, 'no restart path can import a gate cap');
});

test('a merge in flight when the gate passes, fails or times out delays the restart and never aborts it (three cases)', async () => {
  for (const end of [(g) => g.resolve({ ok: true }), (g) => g.resolve({ ok: false, failing: ['x'] }), (g) => g.reject(new Error('Camp suite timed out after 30 min'))]) {
    const { s, restarts, hive } = onRealLanes();
    const gate = {};
    const run = hive.withBatchGateRun('w/a', () => new Promise((resolve, reject) => { Object.assign(gate, { resolve, reject }); })).catch(() => {});
    await restarts.request('chief', {});
    await until(() => hive.gateDrainHolds.has('restart'));
    s.settling = ['A merge by chief is in progress.'];
    end(gate);
    await run;
    await until(() => s.markers === 1);
    await turns();
    assert.equal(restarts.current().phase, 'settle');
    assert.deepEqual(s.wraps, []);
    assert.deepEqual(s.mails, []);
    s.settling = [];
    await until(() => s.wraps.length === 1);
  }
});

test('an autobuild or spawn started during the gate delays the restart and never aborts it', async () => {
  const { s, restarts } = rig();
  s.gate = GATE;
  await restarts.request('chief', {});
  await until(() => s.holds === 1);
  s.settling = ["Camp's autobuild is in progress.", 'bulbasaur is starting: a spawn or checkout is in flight.'];
  s.gate = null;
  await until(() => restarts.current().phase === 'settle');
  s.settling = [s.settling[1]];
  await turns();
  assert.deepEqual(s.wraps, []);
  s.settling = [];
  await until(() => s.wraps.length === 1);
  assert.deepEqual(s.mails, []);
});

test('settle refuses a new merge and waits for the one under way', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-settle-'));
  t.after(() => rmTree(root));
  const { s, restarts } = rig({ takeMarker: () => { s.markers++; return beginCampActivity(root, 'restart'); } });
  s.settling = ['A merge by chief is in progress.'];
  await restarts.request('chief', {});
  await until(() => s.markers === 1);
  await turns();
  assert.deepEqual(s.wraps, [], 'the merge under way finishes first');
  const refused = handleCampMcpCall('merge', { repo: '/r', branch: 'w/b', target: 'master' }, { hiveRoot: root, agentId: 'chief' });
  assert.match(refused.content[0].text, /preparing to restart/);
  s.settling = [];
  await until(() => s.wraps.length === 1);
});

test('a forced restart waits for the gate and skips the settle wait', async () => {
  const { s, restarts } = rig({ blockers: () => ['A merge by chief is in progress.'] });
  s.gate = GATE;
  s.settling = ['A merge by chief is in progress.'];
  assert.equal((await restarts.request('chief', { force: true })).ok, true);
  await until(() => s.holds === 1);
  await turns();
  assert.deepEqual(s.wraps, [], 'force does not skip the gate');
  s.gate = null;
  await until(() => s.wraps.length === 1);
  assert.equal(s.settling.length, 1, 'the merge was still under way');
  assert.equal((await restarts.complete()).ok, true, 'force skips the late blocker check too');
  assert.equal(s.fires, 1);
});

test('an unforced restart with blockers at the request is refused and takes nothing', async () => {
  const { s, restarts } = rig({ blockers: () => ['A merge by chief is in progress.'] });
  const asked = await restarts.request('chief', {});
  assert.equal(asked.ok, false);
  assert.match(asked.error, /merge by chief/);
  await turns();
  assert.deepEqual(s.order, []);
  assert.equal(restarts.current(), null);
});

test('a worker spawned during the gate phase is resumed after the restart', async () => {
  const { s, restarts } = rig();
  s.gate = GATE;
  await restarts.request('chief', {});
  await until(() => s.holds === 1);
  s.resumable = new Set(['old', 'new']);
  s.gate = null;
  await until(() => s.wraps.length === 1);
  assert.deepEqual(s.wraps[0], ['old', 'new']);
});

test('the tool drain gets its full cap after a long gate', async () => {
  const { s, restarts } = rig();
  s.gate = GATE;
  await restarts.request('chief', {});
  await until(() => s.holds === 1);
  s.now = LONG_GATE_MS;
  s.gate = null;
  await until(() => s.wraps.length === 1);
  await restarts.complete();
  assert.equal(s.drains.length, 1);
  assert.equal(s.drains[0].startedAtMs, LONG_GATE_MS, 'the cap counts from the start of the tool phase');
  assert.equal(s.drains[0].gateWaitMs, LONG_GATE_MS);

  let now = LONG_GATE_MS;
  const resumer = new RestartResumer({
    root: () => null, bossId: () => null, live: () => [], unityAgents: () => [], log: () => {}, now: () => now, sleep: async (ms) => { now += ms; },
    openCalls: () => [{ agentId: 'old', tools: ['Bash'], openMs: now }]
  });
  const verdict = await resumer.drainTools(LONG_GATE_MS, () => false, { gateWaitMs: LONG_GATE_MS, settleMs: 0 });
  assert.equal(verdict.capped, true);
  assert.equal(now, LONG_GATE_MS + DRAIN_CAP_MS);
});

test('the drain row logs turnHeldMs apart from gateWaitMs', async () => {
  let now = 40 * MIN;
  const logs = [];
  let polls = 0;
  const resumer = new RestartResumer({
    root: () => null, bossId: () => null, live: () => [], unityAgents: () => [], log: (row) => logs.push(row), now: () => now, sleep: async (ms) => { now += ms; },
    openCalls: () => (++polls <= 2 ? [{ agentId: 'old', tools: ['Bash'], openMs: MIN }] : [])
  });
  // The tool phase began 3 s ago, with the wrap-up.
  await resumer.drainTools(now - 3_000, () => false, { gateWaitMs: 39 * MIN, settleMs: 5_000 });
  const rows = logs.filter((row) => row.kind === 'restart-drain');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gateWaitMs, 39 * MIN);
  assert.equal(rows[0].settleMs, 5_000);
  assert.equal(rows[0].turnHeldMs, 3_000 + 2 * DRAIN_POLL_MS);
});

test('a restart whose wrap-up cannot start frees the lanes and the next gate runs', async () => {
  for (const startWrapUp of [() => ({ ok: false, error: 'Wrap-up could not start.' }), () => { throw new Error('Wrap-up could not start.'); }]) {
    const { s, restarts, hive } = onRealLanes({ startWrapUp });
    let endGate;
    const running = hive.withBatchGateRun('w/a', () => new Promise((resolve) => { endGate = resolve; }));
    await restarts.request('chief', {});
    await until(() => hive.gateDrainHolds.has('restart'));
    let nextRan = false;
    const next = gateRunOutsideQueue(hive, 'w/b', async () => { nextRan = true; });
    await turns();
    assert.equal(nextRan, false, 'the lanes are held while the restart waits');
    endGate();
    await running;
    await until(() => restarts.current() === null);
    await next;
    assert.equal(nextRan, true);
    assertFree(s);
    assert.equal(s.mails.length, 1);
    assert.match(s.mails[0], /Wrap-up could not start/);
    assert.equal((await restarts.request('chief', {})).ok, true, 'a later request is taken');
  }
});

test('a restart that fails after its wrap-up frees the lanes, the marker and the turns', async () => {
  for (const [over, late] of [
    [{}, ['A merge by chief is in progress.']],
    [{ fire: async () => ({ ok: false, error: 'watchdog did not start' }) }, []],
    [{ fire: async () => { throw new Error('quit failed'); } }, []]
  ]) {
    const { s, restarts } = rig(over);
    await restarts.request('chief', {});
    await until(() => s.wraps.length === 1);
    assert.equal(s.turnsHeld, true);
    s.settling = late;
    assert.equal((await restarts.complete()).ok, false);
    assertFree(s);
    assert.equal(restarts.current(), null);
    assert.equal(s.mails.length, 1);
    assert.equal(s.fires, 0);
  }
});

test('a completed quit keeps the lane hold', async () => {
  const { s, restarts } = rig();
  await restarts.request('chief', {});
  await until(() => s.wraps.length === 1);
  assert.equal((await restarts.complete()).ok, true);
  assert.equal(s.fires, 1);
  assert.equal(s.holds, 1);
  assert.equal(s.turnsHeld, true, 'no turn starts while the process goes away');
});

/** A restart waiting in `phase`. The merge in settle began after the request, so the request-time check was clear. */
async function waitingIn(phase) {
  const r = rig();
  if (phase === 'gate') r.s.gate = GATE;
  if (phase === 'settle') r.s.settling = ['A merge by chief is in progress.'];
  await r.restarts.request('chief', {});
  await until(() => r.s.holds === 1 && r.restarts.current().phase === phase && (phase !== 'tools' || r.s.wraps.length === 1));
  return r;
}

test('a second restart request joins the first and starts no second drain', async () => {
  for (const phase of ['gate', 'settle', 'tools']) {
    const { s, restarts, rows } = await waitingIn(phase);
    const second = await restarts.request('lime', {});
    assert.deepEqual({ ok: second.ok, joined: second.joined, phase: second.phase }, { ok: true, joined: true, phase });
    assert.equal(rows('restart-joined').length, 1);
    assert.equal(rows('restart-joined')[0].by, 'lime');
    s.gate = null;
    s.settling = [];
    await until(() => s.wraps.length === 1);
    await turns();
    await restarts.complete();
    assert.equal(s.wraps.length, 1);
    assert.equal(s.drains.length, 1);
    assert.equal(s.fires, 1);
    assert.equal(s.order.filter((step) => step === 'hold').length, 1);
  }
});

async function cancelFrees(phase, by) {
  const { s, restarts } = await waitingIn(phase);
  const wraps = s.wraps.length;
  assert.equal(s.turnsHeld, phase === 'tools');
  assert.equal(restarts.cancel(by, 'cancelled'), true);
  assert.equal(restarts.current(), null);
  assertFree(s);
  assert.equal(s.published.at(-1), null, 'the banner clears');
  s.gate = null;
  s.settling = [];
  await turns();
  assert.equal(s.wraps.length, wraps, 'nothing starts later');
  assert.equal(s.fires, 0);
  assertFree(s);
  assert.equal(restarts.cancel(by, 'cancelled'), false, 'nothing left to cancel');
}

// That each caller reaches cancel() is the wiring test in shutdown-phases-914.
test('cancelling in the gate phase from the banner or the Boss frees the lanes', async () => {
  for (const by of ['lime', 'chief']) await cancelFrees('gate', by);
});

test('cancelling in settle frees the lanes and the marker', () => cancelFrees('settle', 'lime'));

test('cancelling in the tool phase frees the lanes, the marker and held starts', () => cancelFrees('tools', 'lime'));

test('a cancel before the lanes are held leaves them free', async () => {
  const { s, restarts } = rig();
  s.gate = GATE;
  await restarts.request('chief', {});
  restarts.cancel('chief', 'cancelled');
  await turns();
  assertFree(s);
});

test('restart, cancel, restart on one gate starts one tool phase and keeps the new hold', async () => {
  const { s, restarts } = rig();
  s.gate = GATE;
  await restarts.request('chief', {});
  await until(() => s.holds === 1);
  restarts.cancel('chief', 'cancelled');
  await restarts.request('chief', {});
  await until(() => s.holds === 1);
  await turns();
  assert.equal(s.holds, 1, 'the old waiter did not release the new hold');
  s.gate = null;
  await until(() => s.wraps.length === 1);
  await turns();
  await restarts.complete();
  assert.equal(s.wraps.length, 1);
  assert.equal(s.drains.length, 1);
  assert.equal(s.fires, 1);
  assert.equal(s.markers, 1);
});

test('a cancel during the tool drain never quits', async () => {
  let release;
  const { s, restarts } = rig({ drainTools: () => new Promise((resolve) => { release = () => resolve({ cancelled: false }); }) });
  await restarts.request('chief', {});
  await until(() => s.wraps.length === 1);
  const done = restarts.complete();
  await until(() => release);
  restarts.cancel('lime', 'cancelled');
  release();
  assert.equal((await done).ok, false);
  await turn();
  assert.equal(s.fires, 0);
  assertFree(s);
});

test('a restart and a shutdown request refuse each other by name', async () => {
  const { s, restarts } = rig();
  s.shutdownPending = true;
  const refused = await restarts.request('chief', {});
  assert.equal(refused.ok, false);
  assert.match(refused.error, /shutdown/i);
  s.shutdownPending = false;
  const { shutdownRefusal } = loadTs('src/main/campRestartRequest.ts');
  for (const phase of ['gate', 'settle', 'tools']) assert.match(shutdownRefusal({ restart: { by: 'chief', phase }, external: false }), /restart/i);
  assert.match(shutdownRefusal({ restart: null, external: true }), /restart/i);
  assert.equal(shutdownRefusal({ restart: null, external: false }), null);
});

test('a restart request joins a waiting external restart', async () => {
  const { s, restarts, rows } = rig();
  s.externalPending = true;
  s.gate = GATE;
  const asked = await restarts.request('chief', {});
  assert.deepEqual({ ok: asked.ok, joined: asked.joined, phase: asked.phase }, { ok: true, joined: true, phase: 'gate' });
  s.gate = null;
  await turns();
  assert.deepEqual(s.order, [], 'the external restart keeps the only waiter');
  assert.equal(rows('restart-joined').length, 1);
});
