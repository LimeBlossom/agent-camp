'use strict';

// Card task-20261214052239-857: a Camp restart must not throw away merge-lane work. The batch verdicts and
// declined tips persist to <hive>/batch-verdicts.json, the restart drain waits for the in-flight batch gate and keeps
// the lane held until the quit, and every quit path logs camp-quit with its via. One test per frozen design row.
//
// Pinned API (this file is the spec for step 3):
//   HiveManager: batchGateRun {since, branch}|null (set around every camp batchedGateResult call, cleared in finally),
//     gateDrainHolds Set of 'restart'|'close' (the lane starts no job while it is non-empty), holdGateDrain(owner),
//     releaseGateDrain(owner) (kicks the lane), quitting boolean.
//   <hive>/batch-verdicts.json: {version:1, verdicts:[[repo\0tree, CampSuiteResult]], declined:[repo\0tip]} (base dropped, card 877).
//   restartResume.ts: waitForGate and RestartResumerDeps.batchGate; a restart's gate wait has no cap (card 914).
//   closeDrain.ts: CLOSE_GATE_CAP_MS (25 min), the window close's cap.
//   CampRestartController options: holdGate, releaseGate, setQuitting; teardownAndQuit('restart').
//   src/main/closeDrain.ts createCloseDrain({hive, drain, quit, setQuitting}) -> {confirm, dismiss}.
//   src/main/campQuit.ts QUIT_VIAS and createCampQuit({log, teardown}) -> (via) => void.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { git, settle, until, floor, skipped, declineThenMoveMain, heldFloor, controllerFixture, closeFixture, externalDrain, externalQuit } = require('../test-support/batch-verdict-restart-857-fixture.cjs');

const tipsOf = (f, ...names) => names.map((n) => f.tip(n));

const batches = (hive) => hive.logs.filter((e) => e.kind === 'camp-batch-gate');

test('a bisect cut short by a restart replays its saved runs and runs only what is left', async (t) => {
  const f = floor(t, { red: ['w-c.txt'], unmerged: ['w/a', 'w/b', 'w/c', 'w/d'] });
  const one = f.newHive();
  const inner = one.campSuiteRunner;
  let killedRun;
  const killed = new Promise((resolve) => { killedRun = resolve; });
  // The bisect's last group (a, b, d) is the run the restart kills.
  one.campSuiteRunner = async (plan, opts) => {
    const files = f.git('ls-tree', '--name-only', plan.candidate).split('\n');
    if (files.includes('w-d.txt') && !files.includes('w-c.txt') && files.includes('w-a.txt')) { one.quitting = true; killedRun(); return new Promise((resolve) => { one.unblock.killed = () => resolve({ ok: false, reason: 'killed', failing: [] }); }); }
    return inner(plan, opts);
  };
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) one.queue(b);
  // The bisect runs groups one at a time and saves each finished run before the next starts, so the killed run is the last.
  await killed;
  const ran = one.gates.length;
  assert.ok(ran >= 3, JSON.stringify(one.gates));
  assert.ok(f.saved().runs.length >= 3, 'the finished runs were saved: ' + JSON.stringify(f.saved().runs?.length));
  const two = f.newHive({ unmerged: [] });
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) two.queue(b);
  await two.whenSettled('w/d');
  assert.deepEqual(two.gates.slice(0, 1), [['w-a.txt', 'w-b.txt', 'w-d.txt']], 'only the killed run ran again: ' + JSON.stringify(two.gates));
  assert.ok(two.logs.filter((e) => e.kind === 'camp-batch-gate-run-reused').length >= 3);
  assert.deepEqual(batches(two)[0].declined, ['w/c']);
  for (const b of ['w/a', 'w/b', 'w/d']) assert.equal(two.results[b].result?.ok, true, b);
});

test('dones a land-at stop left unjudged start the next batch narrowed to the red files, across a restart', async (t) => {
  const F = ['Tests/Broken.test.cjs'];
  const withFiles = (hive) => {
    const inner = hive.campSuiteRunner;
    hive.narrowedTo = [];
    hive.campSuiteRunner = async (plan, opts) => {
      hive.narrowedTo.push(opts?.files ?? null);
      const result = await inner(plan, opts);
      return result.ok ? result : { ...result, files: F };
    };
    hive.batchLandAt = 1;
    return hive;
  };
  const f = floor(t, { red: ['w-c.txt'], holdAfter: 'w/a' });
  const one = withFiles(f.newHive());
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) one.queue(b);
  await one.whenSettled('w/a');
  assert.deepEqual(batches(one)[0].unjudged, ['w/c', 'w/d']);
  assert.deepEqual(f.saved().suspects, [['camp\0' + f.repo + '\0master', { tips: tipsOf(f, 'w/c', 'w/d'), files: F }]]);
  const two = withFiles(f.newHive());
  for (const b of ['w/b', 'w/c', 'w/d']) two.queue(b);
  await two.whenSettled('w/d');
  assert.equal(two.logs.filter((e) => e.kind === 'camp-batch-gate-suspects').length, 1);
  assert.deepEqual(two.narrowedTo[0], F, 'the first run after the restart is narrowed: ' + JSON.stringify(two.narrowedTo));
  assert.ok(!two.gates.some((g, i) => g.includes('w-c.txt') && two.narrowedTo[i] === null), 'no full suite ran on w/c again: ' + JSON.stringify([two.gates, two.narrowedTo]));
  assert.deepEqual(batches(two)[0].declined, ['w/c']);
  assert.equal(two.results['w/d'].result?.ok, true);
  assert.equal(f.saved().suspects.length, 0, 'the suspects were used up');
});

test('declined batch tips survive a restart and stay out of the next batch', async (t) => {
  const f = floor(t, { holdAfter: 'w/a', unmerged: ['w/a'], red: ['w-b.txt'] });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.settled['w/a']);
  assert.equal(one.settled['w/a'], true);
  const [tipB] = tipsOf(f, 'w/b');
  assert.ok(f.saved().declined.includes(f.repo + '\0' + tipB), JSON.stringify(f.saved().declined));
  // w/d heads the next batch: w/a's own green was saved by the first batch, so its replay would merge on that green
  // and never batch.
  const two = f.newHive();
  two.queue('w/d');
  two.queue('w/b');
  await settle(two);
  assert.equal(skipped(two).length, 1, JSON.stringify(two.logs.map((e) => e.kind)));
  assert.deepEqual(skipped(two)[0].branches, ['w/b']);
});

test('a tip declined on an older base stays out of the next batch after main moves', async (t) => {
  const f = await declineThenMoveMain(t);
  const two = f.newHive();
  two.queue('w/d');
  two.queue('w/b');
  await settle(two);
  assert.equal(skipped(two).length, 1, JSON.stringify(two.logs.map((e) => e.kind)));
  assert.deepEqual(skipped(two)[0].branches, ['w/b']);
  assert.deepEqual(two.gates[0], ['later.txt', 'w-d.txt'], 'w/d was gated without w/b: ' + JSON.stringify(two.gates));
});

test('batch expectations are not persisted, so a restart leaves no stale expectation', async (t) => {
  const f = floor(t, { holdAfter: 'w/a' });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.settled['w/a']);
  assert.ok(one.gtBatchExpect.size >= 1, 'the batch set expectations in memory');
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved).sort(), ['declined', 'runs', 'suspects', 'verdicts', 'version']);
  // Main moves, so w/b's saved verdict no longer matches its tree: the miss must not blame a pre-restart batch.
  fs.writeFileSync(path.join(f.repo, 'later.txt'), 'later\n');
  f.git('add', 'later.txt');
  f.git('commit', '-qm', 'later');
  const two = f.newHive();
  two.queue('w/b');
  await settle(two);
  assert.equal(two.gtBatchExpect.size, 0);
  assert.equal(two.logs.filter((e) => e.kind === 'camp-batch-verdict-missed').length, 0);
});

test('the merge lane starts no new gate while a restart drains', async (t) => {
  const { hive, finishG1, started, laneHeld } = heldFloor(t);
  await started();
  const { controller } = controllerFixture(t, hive, { drain: () => new Promise(() => {}) });
  controller.request({});
  assert.ok(await until(() => hive.gateDrainHolds.has('restart')), 'the restart hold is set');
  assert.deepEqual([...hive.gateDrainHolds], ['restart'], 'the hold is set before the drain is awaited');
  await finishG1();
  assert.equal(await until(laneHeld), true, 'the lane parked on the restart hold');
  assert.deepEqual(hive.started, ['w/a'], 'B did not start while the restart drains');
});

test('closing Camp mid-gate holds the lane from drain ready until quit', async (t) => {
  const { hive, finishG1, started, laneHeld } = heldFloor(t);
  await started();
  assert.ok(hive.batchGateRun, 'G1 is in flight');
  const { close, quits } = closeFixture(t, hive, { drain: async () => { await until(() => !hive.batchGateRun, 5000); assert.equal(await until(laneHeld), true, 'the lane parked on the close hold'); return { ready: true, capped: false, holding: [], cut: [] }; } });
  const confirmed = close.confirm();
  assert.ok(await until(() => hive.gateDrainHolds.has('close')), 'the close hold is set');
  assert.deepEqual([...hive.gateDrainHolds], ['close']);
  await finishG1();
  await confirmed;
  assert.equal(quits.length, 1);
  assert.equal(quits[0].via, 'close');
  assert.deepEqual(quits[0].holds, ['close'], 'the close hold was still set at quit');
  assert.deepEqual(quits[0].started, ['w/a'], 'no gate started for the queued card between drain ready and quit');
});

test('a failed close drain releases the lane', async (t) => {
  for (const failing of ['drain', 'quit']) {
    const { hive, finishG1, started } = heldFloor(t);
    await started();
    const over = failing === 'drain'
      ? { drain: async () => { await until(() => hive.settled['w/a']); throw new Error('drain broke'); } }
      : { drain: async () => { await until(() => hive.settled['w/a']); return { ready: true, capped: false, holding: [], cut: [] }; }, quit: () => { throw new Error('quit failed'); } };
    const { close, isQuitting } = closeFixture(t, hive, over);
    const confirmed = close.confirm().catch(() => 'rejected');
    assert.ok(await until(() => hive.gateDrainHolds.has('close')), failing + ': close hold taken');
    await finishG1();
    await confirmed;
    assert.ok(await until(() => hive.started.includes('w/b')), failing + ': w/b gate started');
    assert.deepEqual([...hive.gateDrainHolds], [], failing);
    assert.equal(isQuitting(), false, failing + ': quitting cleared');
    assert.deepEqual(hive.started, ['w/a', 'w/b'], failing);
  }
});

test('an external restart mid-gate holds the lane, waits for the gate and quits before a new gate starts', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  assert.ok(hive.batchGateRun, 'G1 is in flight');
  const { run, quits } = externalDrain(hive);
  const done = run();
  assert.ok(await until(() => hive.gateDrainHolds.has('external')), 'external hold set');
  assert.deepEqual([...hive.gateDrainHolds], ['external']);
  assert.deepEqual(quits, [], 'no quit while the gate runs');
  await finishG1();
  await done;
  assert.equal(quits.length, 1);
  assert.deepEqual(quits[0].holds, ['external'], 'the hold was still set at quit');
  assert.deepEqual(quits[0].started, ['w/a'], 'no gate started for the queued card');
});

test('a failed quit on any other via keeps the watchdog armed and hive.quitting set, and the timer force-exits (card 850)', async (t) => {
  const { hive } = heldFloor(t);
  const { teardownAndQuit, exits, timers, watchdog } = externalQuit(hive);
  for (const via of ['signal', 'close', 'close-now', 'restart', 'window-all-closed']) {
    assert.throws(() => teardownAndQuit(via), /teardown failed/);
    assert.equal(hive.quitting, true, via);
    assert.equal(watchdog.armed(), true, via);
    assert.equal(timers.size, 1, via);
  }
  assert.deepEqual(exits, []);
  for (const timer of timers) timer.fn();
  assert.deepEqual(exits, [0], 'the hard exit still fires');
});

test('a close during an external restart drain quits now', async (t) => {
  const { hive, started } = heldFloor(t);
  await started();
  externalDrain(hive, { drain: () => new Promise(() => {}) }).run();
  assert.ok(await until(() => hive.gateDrainHolds.has('external')), 'the external drain holds the lane');
  const { close, quits } = closeFixture(t, hive);
  await close.confirm();
  assert.equal(quits[0]?.via, 'close-now');
});
