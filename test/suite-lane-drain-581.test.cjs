'use strict';

// Card task-20261222015833-581: a quit drain waits for the WWR gate lane as it does for the Camp suite lane, no lane
// starts once the drain holds, and a drain that reaches its cap ends the lane runs and logs what it cut.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore } = loadTs('src/main/hiveSeams.ts');
const { drainBatchGate, CLOSE_GATE_CAP_MS } = loadTs('src/main/closeDrain.ts');
const { drainForExternalRestart } = loadTs('src/main/campExternalRestart.ts');
const { waitForGate } = loadTs('src/main/restartResume.ts');
const { brokerEditModeRunner } = loadTs('src/main/gtMergeSuite.ts');
const cutSuiteLanes = (...args) => loadTs('src/main/suiteLaneRuns.ts').cutSuiteLanes(...args);
const gateRunOutsideQueue = (...args) => loadTs('src/main/suiteLaneRuns.ts').gateRunOutsideQueue(...args);

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const fakeGit = (cwd, args) => {
  if (args[0] === 'rev-parse') return { status: 0, stdout: (/master|lime\/local/.test(String(args[args.length - 1])) ? BASE : TIP) + '\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
};

const turn = () => new Promise((resolve) => setImmediate(resolve));
// Enough event loop turns for every queued link to run as far as it can.
const turns = async () => { for (let i = 0; i < 50; i++) await turn(); };
// Waits on the state itself: the test runner's timeout bounds a hang.
const until = async (cond) => { while (!cond()) await turn(); };

const PLANS = {
  gt: { repo: '/wwr', kind: 'GT', target: 'master', branch: 'w/gt', worktree: '.', base: BASE, candidate: TIP },
  camp: { repo: '/camp', target: 'lime/local', branch: 'w/camp', worktree: '.', base: BASE, candidate: TIP }
};

// Both lanes' runners stay running until the test ends them, and reject when their signal aborts, as the real ones do.
function floor() {
  const home = '/fake/home';
  const hive = new HiveManager(() => home);
  hive.setStore(memoryHiveStore({ [home + '/hive/tasks.json']: JSON.stringify({ tasks: [] }) }));
  hive.setFfMergeDeps({ repos: { Camp: home, GT: home }, git: fakeGit });
  const logs = [];
  const append = hive.appendLog.bind(hive);
  hive.appendLog = (row) => { logs.push(row); return append(row); };
  const runs = [];
  const runner = (plan, options) => new Promise((resolve, reject) => {
    runs.push({ plan, signal: options?.signal, end: () => resolve({ ok: true, line: 'green' }) });
    options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  hive.campSuiteRunner = runner;
  hive.gtSuiteRunner = runner;
  const results = [];
  const queue = (lane) => hive.queueCampSuite(PLANS[lane], () => true, (e) => results.push(e), undefined, undefined, () => results.push('gate-failure'));
  return { hive, logs, runs, results, queue };
}

// The external restart's wiring in mainStall: it waits for the gate and never cuts it (card 914).
function externalDrain(f, seen) {
  return drainForExternalRestart({
    token: 't', capMs: 1,
    hold: () => f.hive.holdGateDrain('external'),
    release: () => f.hive.releaseGateDrain('external'),
    drain: async () => { await waitForGate({ gate: () => f.hive.batchGateRun, isCancelled: () => false, now: () => 0, sleep: turn }); return { capped: false }; },
    log: (row) => f.hive.appendLog(row),
    quit: () => seen.push('quit')
  });
}

// The window close's drain in mainStall, with an injected clock: the one drain with a cap.
function closeDrainRun(f, clock) {
  f.hive.holdGateDrain('close');
  return drainBatchGate(0, () => false, () => f.hive.batchGateRun, { now: () => clock.now, sleep: turn, onCap: () => cutSuiteLanes(f.hive, 'close') });
}

for (const lane of ['gt', 'camp']) {
  test(`an external restart does not quit while a ${lane} suite lane runs`, async () => {
    const f = floor();
    f.queue(lane);
    await until(() => f.runs.length === 1);
    const seen = [];
    const drained = externalDrain(f, seen);
    await turns();
    assert.deepEqual(seen, [], 'Camp quit with the suite still running');
    f.runs[0].end();
    await drained;
    assert.deepEqual(seen, ['quit']);
    assert.equal(f.runs[0].signal.aborted, false, 'a run that ends inside the cap is not cut');
  });

  test(`no ${lane} suite lane starts once a drain holds, and it starts when the hold is released`, async () => {
    const f = floor();
    f.hive.holdGateDrain('restart');
    f.queue(lane);
    await turns();
    assert.equal(f.runs.length, 0, 'a new lane started during the drain');
    f.hive.releaseGateDrain('restart');
    await until(() => f.runs.length === 1);
    f.runs[0].end();
    await f.hive.campSuiteQueue;
    assert.equal(f.results[0].result?.ok, true);
  });

  test(`a close drain that reaches its cap ends the ${lane} run, logs it, and judges nothing`, async () => {
    assert.ok(CLOSE_GATE_CAP_MS > 0, 'the close drain has a cap');
    const f = floor();
    f.queue(lane);
    await until(() => f.runs.length === 1);
    const clock = { now: 0 };
    const drained = closeDrainRun(f, clock);
    await turns();
    clock.now = CLOSE_GATE_CAP_MS;
    await drained;
    assert.equal(f.runs[0].signal.aborted, true, 'the run is ended');
    const cut = f.logs.find((row) => row.kind === 'suite-lane-cut');
    assert.equal(cut?.by, 'close');
    assert.deepEqual(cut.branches, [PLANS[lane].branch]);
    assert.deepEqual(cut.runs.map((r) => [r.lane, r.candidate]), [[lane, TIP]]);
    await turns();
    assert.deepEqual(f.results, [], 'a run cut for a quit is neither a red nor a gate failure');
    // A quit that fails releases the hold: the suite runs again.
    f.hive.releaseGateDrain('close');
    await until(() => f.runs.length === 2);
    f.runs[1].end();
    await f.hive.campSuiteQueue;
    assert.equal(f.results[0].result?.ok, true);
  });
}

test('a gate run asked for outside the queue waits out a drain too', async () => {
  const f = floor();
  f.hive.holdGateDrain('restart');
  let started = false;
  const run = gateRunOutsideQueue(f.hive, 'w/direct', async () => { started = true; });
  await turns();
  assert.equal(started, false);
  f.hive.releaseGateDrain('restart');
  await run;
  assert.equal(started, true);
});

test('an aborted EditMode gate stops its Unity run at the abort, not at the next poll', async () => {
  const abort = new AbortController();
  const cancelled = [];
  const queue = { submit: async () => {}, reported: () => false, waiting: () => false, withdraw: async () => false, collect: async () => ({}) };
  const run = brokerEditModeRunner(() => queue, { clock: { now: () => 0, sleep: () => new Promise(() => {}) }, cancel: (id) => cancelled.push(id) });
  void run('/tree', '/results.xml', abort.signal).catch(() => {});
  await turns();
  abort.abort();
  assert.equal(cancelled.length, 1);
});

