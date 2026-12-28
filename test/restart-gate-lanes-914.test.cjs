'use strict';

/**
 * Card task-20261224124135-914: a restart waits for a gate with no cap of its own, so every lane it waits on needs a
 * bound. A batch of up to 12 runs pauses between runs while a drain holds, so the wait is one run, not twelve.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { floor, RestartResumer } = require('../test-support/batch-verdict-restart-857-fixture.cjs');
const { rig, pollTurn, turns, until } = require('../test-support/camp-restart-request-914.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore } = loadTs('src/main/hiveSeams.ts');
const { RestartPending, maintenanceReasons } = loadTs('src/main/restartPending.ts');
const lanes = loadTs('src/main/suiteLaneRuns.ts');

const BRANCHES = ['w/a', 'w/b', 'w/c'];
const verdicts = (hive) => BRANCHES.map((b) => [b, hive.results[b].result.ok]);
const allSettled = (hive) => until(() => BRANCHES.every((b) => hive.settled[b]));

const waiter = (hive) => new RestartResumer({
  root: () => null, bossId: () => null, live: () => [], openCalls: () => [], unityAgents: () => [], log: () => {},
  batchGate: () => hive.batchGateRun, sleep: pollTurn
});

/** A red batch whose first run has ended while a restart holds the lanes: the bisect still has runs to start. */
async function pausedBatch(t) {
  const f = floor(t, { red: ['w-b.txt'], onGate: (h) => { if (h.gates.length === 1) h.holdGateDrain('restart'); } });
  const hive = f.newHive();
  t.after(() => hive.releaseGateDrain('restart'));
  for (const b of BRANCHES) hive.queue(b);
  await until(() => hive.gates.length > 0 && hive.batchGateRun === null);
  return { f, hive };
}

test('no new gate starts while a restart is pending', async (t) => {
  const { hive } = await pausedBatch(t);
  hive.queue('x/1', 'dev');
  let outside = false;
  const direct = lanes.gateRunOutsideQueue(hive, 'w/direct', async () => { outside = true; });
  await turns();
  assert.equal(hive.gates.length, 1, 'neither the bisect nor the queue started one: ' + JSON.stringify(hive.gates));
  assert.equal(outside, false, 'nor a run asked for outside the queue');
  hive.releaseGateDrain('restart');
  await direct;
  await until(() => hive.settled['x/1']);
  await allSettled(hive);
});

test('a restart fires while a batch waits paused between runs', async (t) => {
  const { hive } = await pausedBatch(t);
  assert.deepEqual(hive.runningGates(), []);
  assert.equal((await waiter(hive).waitGate(() => false)).cancelled, false);
  // The close cut reads the same list: a paused batch is not a run it can cut.
  lanes.cutSuiteLanes(hive, 'close');
  assert.deepEqual(hive.logs.filter((row) => row.kind === 'suite-lane-cut'), []);
});

test('a planned shutdown fires while a batch waits paused between runs', async (t) => {
  const { hive } = await pausedBatch(t);
  const gates = hive.runningGates().map((r) => r.branch);
  const fired = [];
  const sw = new RestartPending({ root: () => null, fire: (_by, kind) => { fired.push(kind); return { ok: true }; }, released: () => {}, mailBoss: () => {}, log: () => {} });
  sw.set('lime', [], { working: [], inToolCall: [], gates, maintenance: maintenanceReasons({ mergesBy: [], autobuild: null, spawning: [], wrapUp: false, gates }) }, 'shutdown');
  assert.deepEqual(fired, ['shutdown']);
});

test('cancelling the restart resumes the paused batch, with the verdicts it would have reached', async (t) => {
  const plain = floor(t, { red: ['w-b.txt'] }).newHive();
  for (const b of BRANCHES) plain.queue(b);
  await allSettled(plain);
  assert.ok(plain.gates.length > 1, 'the fixture batch bisects');

  const { hive } = await pausedBatch(t);
  hive.releaseGateDrain('restart');
  await allSettled(hive);
  assert.deepEqual(hive.gates, plain.gates);
  assert.deepEqual(verdicts(hive), verdicts(plain));
});

test('a failed gate saves its verdict before the tool phase', async (t) => {
  const f = floor(t, { red: ['w-a.txt'], block: ['w/a'] });
  const hive = f.newHive();
  t.after(() => hive.releaseGateDrain('restart'));
  hive.queue('w/a');
  await until(() => hive.unblock['w/a']);
  let atWrapUp;
  const { restarts } = rig({
    gate: () => hive.batchGateRun,
    hold: () => hive.holdGateDrain('restart'),
    release: () => hive.releaseGateDrain('restart'),
    startWrapUp: () => { atWrapUp = { result: hive.results['w/a']?.result, holds: [...hive.gateDrainHolds] }; return { ok: true }; },
    // The verdict lands a few ms after the run ends and a poll is 1 s, so one poll here lasts until it lands. This hangs
    // if the hold blocks the verdict, and fails below if the restart does not wait for the gate.
    sleep: async () => { hive.unblock['w/a'](); await until(() => hive.settled['w/a']); }
  });
  await restarts.request('chief', {});
  await until(() => atWrapUp);
  assert.equal(atWrapUp.result?.ok, false);
  assert.deepEqual(atWrapUp.holds, ['restart'], 'the hold did not stop the verdict');
});

function memoryHive() {
  const home = '/fake/home';
  const hive = new HiveManager(() => home);
  hive.setStore(memoryHiveStore({ [home + '/hive/tasks.json']: JSON.stringify({ tasks: [] }) }));
  hive.setFfMergeDeps({ repos: { Camp: home, GT: home }, git: () => ({ status: 0, stdout: '', stderr: '' }) });
  return hive;
}

// Mock clock: a run with no bound fails here instead of hanging the file.
const BOUND = 1_000;
async function endsAtBound(t, start) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hive = memoryHive();
  hive.campSuiteJobBoundMs = BOUND;
  hive.gtSuiteJobBoundMs = BOUND;
  const seen = {};
  const stuck = (signal) => { seen.signal = signal; return new Promise(() => {}); };
  let error = null;
  lanes.gateRunOutsideQueue(hive, 'w/stuck', () => start(hive, stuck)).catch((e) => { error = e; });
  await until(() => seen.signal);
  assert.notEqual(hive.batchGateRun, null);
  t.mock.timers.tick(BOUND);
  await turns();
  assert.match(String(error), /timed out/);
  assert.equal(seen.signal.aborted, true, 'the suite process is ended, not left running');
  assert.equal(hive.batchGateRun, null);
  assert.equal(hive.suiteLaneRuns.size, 0);
}

test('a pre-merge Camp run that never settles ends at its bound', (t) => endsAtBound(t, (hive, stuck) => (
  lanes.laneSuiteRun(hive, 'camp', { repo: '/r', candidate: 'c' }, (abort) => stuck(abort.signal))
)));

test('a pre-merge WWR run that never settles ends at its bound', (t) => endsAtBound(t, (hive, stuck) => {
  hive.gtSuiteRunner = (_plan, { signal }) => stuck(signal);
  return hive.runGtGate({ repo: '/r', candidate: 'c' }, 'master', 'w/stuck');
}));

/** A gate run cut by a window close, then the quit fails. `during` runs while the lanes are still held. */
async function cutThenFailedQuit(t, start, during) {
  const hive = memoryHive();
  t.after(() => hive.releaseGateDrain('close'));
  const seen = { starts: 0, error: null };
  const run = (signal) => {
    if (++seen.starts > 1) return Promise.resolve({ ok: true });
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('ended by the close'))));
  };
  const settled = start(hive, run).catch((e) => { seen.error = e; });
  await until(() => seen.starts === 1);
  hive.holdGateDrain('close');
  lanes.cutSuiteLanes(hive, 'close');
  await during(hive);
  hive.releaseGateDrain('close');
  await settled;
  return seen;
}

const CUT_PLAN = { repo: '/r', candidate: 'c' };
const CUT_RUNS = {
  Camp: (hive, run) => lanes.laneSuiteRun(hive, 'camp', CUT_PLAN, (abort) => run(abort.signal)),
  WWR: (hive, run) => { hive.gtSuiteRunner = (_plan, { signal }) => run(signal); return hive.runGtGate(CUT_PLAN, 'master', 'w/cut'); },
};
for (const [lane, start] of Object.entries(CUT_RUNS)) {
  test(`a ${lane} run cut by a close starts again when the quit fails`, async (t) => {
    const seen = await cutThenFailedQuit(t, start, turns);
    assert.deepEqual([seen.starts, seen.error], [2, null]);
  });

  test(`a ${lane} run whose job ended while the close held the lanes does not start again`, async (t) => {
    const seen = await cutThenFailedQuit(t, start, async (hive) => {
      await until(() => hive.suiteLaneRuns.size === 0);
      lanes.abortSuiteRun(hive, CUT_PLAN);
    });
    assert.equal(seen.starts, 1);
    assert.ok(seen.error, 'the caller is told the run was dropped');
  });

  test(`a ${lane} run whose job ended as the close cut it does not start again`, async (t) => {
    const seen = await cutThenFailedQuit(t, start, (hive) => lanes.abortSuiteRun(hive, CUT_PLAN));
    assert.equal(seen.starts, 1);
  });
}

test('a review held for a restart does not time out while it waits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const hive = memoryHive();
  let error = null;
  lanes.raceRunDeadline(hive, new Promise(() => {}), BOUND, 'Merge review').catch((e) => { error = e; });
  const pass = async (ms) => { t.mock.timers.tick(ms); await turns(); };
  await pass(BOUND / 2);
  hive.holdGateDrain('restart');
  await pass(10 * BOUND);
  assert.equal(error, null, 'held time counted against the review');
  hive.releaseGateDrain('restart');
  await turns();
  await pass(BOUND / 4);
  assert.equal(error, null, 'the clock went on from where the hold stopped it');
  await pass(BOUND);
  assert.match(String(error), /Merge review timed out/);
});

test('wiring: the merge review runs on the clock that skips held time', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'src/main', file), 'utf8');
  assert.match(read('hiveAutoMerge.ts'), /reviewWait\(abandoned, reviewer\.reviewBranch\(.*limit\('Merge review'\)/);
  assert.match(read('reviewJobs.ts'), /raceRunDeadline\(limit\.hive, step, limit\.ms, limit\.label\)/);
});
