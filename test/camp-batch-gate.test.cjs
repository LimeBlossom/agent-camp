'use strict';

// The Camp merge gate batches like the WWR one: queued dones for one repo and target share one suite run on their
// combined candidate, and only a red run bisects. Real git.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { CAMP_BATCH_SIZE_MAX, GATE_CONFLICT_STACKS_MAX, git, batchFloor, drained, drainedAll, reviewFloor } = require('../test-support/camp-batch-gate-fixture.cjs');

test('drained waits for a lane link queued after the first snapshot, which a one-shot await of campSuiteQueue misses', async () => {
  const { HiveManager } = require('../test-support/camp-batch-gate-fixture.cjs');
  const hive = Object.create(HiveManager.prototype);
  hive.campSuiteLane = hive.campSuiteLane2 = hive.gtSuiteLane = hive.campMergeLane = Promise.resolve();
  let release; const late = new Promise((r) => { release = r; });
  const snapshot = hive.campSuiteQueue;
  let lateDone = false;
  // A job running inside the snapshot links its next turn (a bisect half) after the snapshot was taken.
  snapshot.then(() => { hive.campMergeLane = late.then(() => { lateDone = true; }); });
  await snapshot;
  assert.equal(lateDone, false, 'a one-shot await returns before the late link settles');
  const waiting = drained(hive);
  release();
  await waiting;
  assert.equal(lateDone, true);
});

test('a red Camp batch bisects: only the bad done is declined', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c'], 'w-b.txt');
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  assert.equal(logs.find((e) => e.kind === 'suite-finished' && e.branch === 'w/a').suiteRuns, logs.find((e) => e.kind === 'camp-batch-gate').runs);
  assert.deepEqual(f.gates[0], ['w-a.txt', 'w-b.txt', 'w-c.txt']);
  assert.equal(f.results['w/a'].result?.ok, true, JSON.stringify(f.results['w/a']));
  assert.equal(f.results['w/c'].result?.ok, true, JSON.stringify(f.results['w/c']));
  assert.equal(f.results['w/b'].result?.ok, false);
  assert.deepEqual(f.results['w/b'].result.failing, ['EditMode: Broken.By.w-b.txt']);
  assert.ok(f.gates.length <= 4, JSON.stringify(f.gates));
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-a.txt', 'w-c.txt']);
});

test('a batch whose suite leaks a temp folder bisects to the leaking done and declines it alone', async (t) => {
  const { runCampMergeSuite, SuiteLeakError, suiteLeakLabel } = loadTs('src/main/campMergeSuite.ts');
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c', 'w/d']);
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  f.hive.campSuiteRunner = (plan) => runCampMergeSuite(plan, { runSnapshot: async (repo, head) => {
    if (git(repo, 'ls-tree', '--name-only', head).split('\n').includes('w-c.txt')) throw new SuiteLeakError('the suite leaked temp folders (left in the per-run TMPDIR, 1: shot-cache)', ['shot-cache']);
    return { tests: 1, failed: 0, failures: [] };
  } });
  await drained(f.hive);
  const batch = logs.find((e) => e.kind === 'camp-batch-gate');
  assert.equal(batch.stopped, undefined, JSON.stringify(batch));
  assert.deepEqual(batch.declined, ['w/c'], JSON.stringify(batch));
  assert.deepEqual(f.results['w/c'].result.failing, [suiteLeakLabel('shot-cache')]);
  for (const b of ['w/a', 'w/b', 'w/d']) assert.equal(f.results[b].result?.ok, true, b);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-a.txt', 'w-b.txt', 'w-d.txt']);
});

test('a queue deeper than the batch window gates in windows, and every passed done is covered', async (t) => {
  const branches = Array.from({ length: 40 }, (_, i) => `w/d${String(i).padStart(2, '0')}`);
  const f = batchFloor(t, branches);
  await drained(f.hive);
  // Each gate's tree also holds the dones landed before it.
  assert.deepEqual(f.gates.map((g, i) => g.length - (i ? f.gates[i - 1].length : 0)), [CAMP_BATCH_SIZE_MAX, CAMP_BATCH_SIZE_MAX, 40 - 2 * CAMP_BATCH_SIZE_MAX]);
  for (const b of branches) assert.equal(f.results[b].result?.ok, true, b);
});

test('five review-bound dones share one screen gate instead of five solo gates (card 798)', async (t) => {
  const branches = ['w/a', 'w/b', 'w/c', 'w/d', 'w/e'];
  const f = reviewFloor(t, branches, branches);
  await drained(f.hive);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.deepEqual(f.gates[0], ['w-a.txt', 'w-b.txt', 'w-c.txt', 'w-d.txt', 'w-e.txt']);
  const batches = f.logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.equal(batches.length, 1);
  assert.equal(batches[0].screen, true, JSON.stringify(batches[0]));
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c', 'w/d', 'w/e'], 'screened members take their verdict in batch order');
  for (const b of branches) assert.equal(f.results[b].result?.ok, true, b);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n'), ['base.txt'], 'nothing review-bound lands');
});

test('a green on another branch does not clear a record kept for a different branch', async (t) => {
  const f = reviewFloor(t, ['w/a'], [], null, { cardExtra: () => ({ queueDecline: { branch: 'w/old', head: 'f'.repeat(40), count: 2, at: new Date(Date.now() - 3600e3).toISOString() } }) });
  await drained(f.hive);
  assert.equal(f.results['w/a'].result?.ok, true);
  assert.equal(f.card('card-a').queueDecline?.branch, 'w/old');
});

test('a conflicting done is sent back while the clean dones batch gate is still running (card 853)', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c', 'w/x'], null, { conflicting: ['w/x'] });
  f.hive.gateConflictResolver = async () => ({ ok: false, reason: 'stub', files: [], rounds: 0, durationMs: 0 });
  const inner = f.hive.campSuiteRunner;
  let backAtGateEnd;
  f.hive.campSuiteRunner = async (plan, ...rest) => {
    const out = await inner(plan, ...rest);
    await f.hive.earlyConflictChain;
    backAtGateEnd = f.results['w/x'];
    return out;
  };
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  assert.ok(backAtGateEnd && backAtGateEnd.result?.ok !== true, 'w/x had its conflict result before the batch gate finished');
  assert.ok(logs.some((e) => e.kind === 'camp-batch-gate-conflict-early' && e.branch === 'w/x'));
  assert.equal(logs.filter((e) => e.kind === 'suite-finished' && e.branch === 'w/x').length, 1);
  for (const b of ['w/a', 'w/b', 'w/c']) assert.equal(f.results[b].result?.ok, true, b);
});

test('early conflict runs in different files resolve side by side, within the stack limit', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/x', 'w/y', 'w/z'], null, { conflicting: ['w/x', 'w/y', 'w/z'], conflictFile: (b) => `shared-${b.replace('/', '-')}.txt` });
  f.hive.gateConflictResolver = async () => ({ ok: false, reason: 'stub', files: [], rounds: 0, durationMs: 0 });
  const real = f.hive.resolveConflictAtGate.bind(f.hive);
  let active = 0, peak = 0;
  // Each run holds until a second one is active, so overlap is proved by the code, not by a sleep window.
  let overlapped; const sideBySide = new Promise((r) => { overlapped = r; });
  f.hive.resolveConflictAtGate = async (plan, prepared, ...rest) => {
    // The clean head resolves first, before any early conflict is queued; only the early ones are counted and held.
    if (plan.branch === 'w/a') return real(plan, prepared, ...rest);
    active++; peak = Math.max(peak, active);
    if (active > 1) overlapped();
    await sideBySide;
    try { return await real(plan, prepared, ...rest); } finally { active--; }
  };
  await drainedAll(f.hive);
  assert.ok(peak > 1, `peak ${peak}`);
  assert.ok(peak <= GATE_CONFLICT_STACKS_MAX, `peak ${peak}`);
  assert.equal(f.hive.conflictStacks.length, 3);
});

test('a batch run red with no named failing test stops the bisect: one run, the rest go to their own gates', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c', 'w/d']);
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  const green = f.hive.campSuiteRunner;
  // A combined batch candidate crashes the suite (no test named); one done on its own gate is green.
  f.hive.campSuiteRunner = async (plan) => {
    const r = await green(plan);
    return git(f.repo, 'log', '-1', '--format=%s', plan.candidate) === 'Batch gate candidate' ? { ok: false, reason: 'Full Camp suite could not verify: killed', failing: [] } : r;
  };
  await drained(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.ok(batches.length >= 1, JSON.stringify(logs.map((e) => e.kind)));
  assert.equal(batches[0].runs, 1, JSON.stringify(batches[0]));
  assert.equal(batches[0].stopped, 'Full Camp suite could not verify: killed');
  // The head is unjudged too: it runs its own gate right after (ownVerdict ?? runGate).
  assert.deepEqual(batches[0].unjudged, ['w/a', 'w/b', 'w/c', 'w/d']);
  assert.ok(batches.every((b) => b.runs <= 1), JSON.stringify(batches));
  const run = logs.find((e) => e.kind === 'camp-batch-gate-run');
  assert.deepEqual({ run: run.run, size: run.size, ok: run.ok, failing: run.failing }, { run: 1, size: 4, ok: false, failing: 0 });
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) assert.equal(f.results[b].result?.ok, true, b);
});
