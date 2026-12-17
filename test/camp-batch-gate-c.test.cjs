'use strict';

// Part 3 of 3 of camp-batch-gate.test.cjs; the contract and shared fixture are in the first part and test-support/camp-batch-gate-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { CAMP_BATCH_RUNS_MAX, CAMP_BATCH_SIZE_MAX, git, batchFloor, drained, reviewFloor } = require('../test-support/camp-batch-gate-fixture.cjs');

test('three queued Camp dones run the suite once, the others take the cached verdict', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c']);
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await f.hive.campSuiteQueue;
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.deepEqual(f.gates[0], ['w-a.txt', 'w-b.txt', 'w-c.txt']);
  for (const b of ['w/a', 'w/b', 'w/c']) assert.equal(f.results[b].result?.ok, true, JSON.stringify(f.results[b]));
  assert.match(f.results['w/a'].result.line, /one gate on 3 queued dones/);
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-verdict-used').length, 2, 'the two covered dones use the verdict, no rerun of their own');
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-gate').length, 1);
  // The progress strip's estimate reads these: only the head's row measures a suite run.
  assert.deepEqual(logs.filter((e) => e.kind === 'suite-finished').map((e) => [e.branch, e.suiteRuns]), [['w/a', 1], ['w/b', 0], ['w/c', 0]]);
});

test('a lone Camp done runs its own suite as before', async (t) => {
  const f = batchFloor(t, ['w/a']);
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.gates, [['w-a.txt']]);
  assert.equal(f.results['w/a'].result?.line, 'camp green');
});

test('held review-bound members of a landing batch get verdicts that leave out the earlier held members', async (t) => {
  const branches = ['w/b', 'w/c', 'w/d', 'w/e'];
  const f = reviewFloor(t, branches, ['w/c', 'w/e']);
  await drained(f.hive);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-verdict-used').map((e) => e.branch), ['w/d', 'w/c', 'w/e']);
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-verdict-missed'), []);
  for (const b of branches) assert.equal(f.results[b].result?.ok, true, b);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-b.txt', 'w-d.txt']);
});

test('a red screen member is declined alone; the landing window is unchanged and the review window shrinks', async (t) => {
  const f = reviewFloor(t, ['w/a', 'w/b', 'w/c'], ['w/a', 'w/b', 'w/c'], 'w-b.txt');
  await drained(f.hive);
  assert.equal(f.gates[0].length, 3, JSON.stringify(f.gates));
  assert.equal(f.results['w/a'].result?.ok, true);
  assert.equal(f.results['w/c'].result?.ok, true);
  assert.equal(f.results['w/b'].result?.ok, false);
  assert.deepEqual(f.results['w/b'].result.failing, ['EditMode: Broken.By.w-b.txt']);
  assert.equal(f.hive.batchWindow.get(`camp\0${f.repo}`), undefined, 'a screen batch never moves the landing window');
  const review = f.hive.batchWindow.get(`camp\0${f.repo}\0review`);
  assert.ok(typeof review === 'number' && review < CAMP_BATCH_SIZE_MAX, `review window ${review}`);
  // Card 877: the declined entry drops when the done's own job finishes (here on the screen verdict), so a resend is batched again.
  f.queue('w/b');
  await drained(f.hive);
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-gate-declined-head-alone').map((e) => e.branch), []);
});

test('a batch with many red dones stops bisecting at its run budget and leaves the rest to their own jobs', async (t) => {
  const branches = Array.from({ length: 24 }, (_, i) => `w/r${String(i).padStart(2, '0')}`);
  const reds = branches.filter((_, i) => i % 2 === 1);
  const f = batchFloor(t, branches, reds.map((b) => `${b.replace('/', '-')}.txt`));
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.ok(batches.length >= 1);
  for (const b of batches) assert.ok(b.runs <= CAMP_BATCH_RUNS_MAX, `batch of ${b.branches.length} ran ${b.runs} gates`);
  for (const b of branches) assert.equal(f.results[b].result?.ok, !reds.includes(b), b);
  const landed = git(f.repo, 'ls-tree', '--name-only', 'master').split('\n');
  for (const b of branches) assert.equal(landed.includes(`${b.replace('/', '-')}.txt`), !reds.includes(b), b);
});

test('a queued done that conflicts with the target alone stays out of the batch, so it cannot split the clean ones', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/x', 'w/b', 'w/c'], null, { conflicting: ['w/x'] });
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.equal(batches.length, 1, JSON.stringify(logs.map((e) => e.kind)));
  assert.deepEqual(batches[0].branches, ['w/a', 'w/b', 'w/c']);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-b.txt', 'w-c.txt']]);
  assert.deepEqual(logs.find((e) => e.kind === 'camp-batch-gate-skip-conflict')?.branches, ['w/x']);
  for (const b of ['w/a', 'w/b', 'w/c']) assert.equal(f.results[b].result?.ok, true, b);
  assert.notEqual(f.results['w/x']?.result?.ok, true);
});

test('a conflict the gate resolves after the queue emptied still runs its done (card 853)', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/x'], null, { conflicting: ['w/x'] });
  let release;
  let resolveStarted = false;
  let resolveDone = false;
  const released = new Promise((r) => { release = r; });
  const real = f.hive.resolveConflictAtGate.bind(f.hive);
  f.hive.resolveConflictAtGate = async (plan, prepared, ...rest) => {
    if (plan.branch !== 'w/x') return real(plan, prepared, ...rest);
    resolveStarted = true;
    await released;
    resolveDone = true;
    return { result: { ok: true, line: 'resolved' } };
  };
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  // The early resolve runs detached from the four lanes drained() waits on, so it is still parked here, after the lanes emptied.
  assert.equal(resolveDone, false, 'the resolve is still pending when the queue empties');
  assert.equal(f.hive.campSuitePending, 1, 'only the parked w/x is still pending when the lanes are empty');
  release(); // the resolve finishes only after the queue emptied, with no clock involved
  do await drained(f.hive); while (f.hive.campSuitePending || f.hive.campSuiteJobs.length ? await new Promise((r) => setImmediate(() => r(true))) : false);
  assert.equal(f.hive.campSuitePending, 0, 'nothing stranded in the queue');
  assert.equal(f.hive.campSuiteJobs.length, 0);
  assert.equal(resolveStarted, true, 'the gate resolved w/x');
  assert.ok(logs.some((e) => e.kind === 'suite-started' && e.branch === 'w/x' && !e.early), 'w/x ran its own turn after the early resolve');
});
