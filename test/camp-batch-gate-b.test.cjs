'use strict';

// Part 2 of 3 of camp-batch-gate.test.cjs; the contract and shared fixture are in the first part and test-support/camp-batch-gate-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { CAMP_BATCH_SIZE_MAX, CAMP_BATCH_SIZE_MIN, git, batchFloor, drainedAll, reviewFloor } = require('../test-support/camp-batch-gate-fixture.cjs');

test('passed dones of a batch land in batch order even when card priority would interleave them', async (t) => {
  const card = (priority) => ({ tasks: [{ id: 'card-c', title: 'c', status: 'doing', priority, branch: 'w/c' }] });
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c'], 'w-a.txt', { cards: card('low').tasks });
  // c's card turns urgent while the batch runs, so priority alone would run c before b.
  f.duringFirstGate = () => fs.writeFileSync(path.join(f.home, 'hive', 'tasks.json'), JSON.stringify(card('next')));
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drainedAll(f.hive);
  const batchGates = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.equal(batchGates.length, 1, JSON.stringify(f.gates));
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-verdict-used').length, 2);
  assert.equal(f.results['w/a'].result?.ok, false);
  for (const b of ['w/b', 'w/c']) assert.equal(f.results[b].result?.ok, true, b);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-b.txt', 'w-c.txt']);
});

test('with a deep queue, a covered done waits for the merge before it, so its cached verdict still matches', async (t) => {
  const branches = Array.from({ length: 6 }, (_, i) => `w/d${i}`);
  const f = batchFloor(t, branches, null, { asyncLand: true });
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drainedAll(f.hive);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-verdict-used').length, 5);
  for (const b of branches) assert.ok(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').includes(`${b.replace('/', '-')}.txt`), b);
});

test('a review-bound head screens with the review-bound dones; the dones that merge batch on their own and land', async (t) => {
  const branches = ['w/a', 'w/b', 'w/c', 'w/d'];
  const f = reviewFloor(t, branches, ['w/a', 'w/c']);
  await drainedAll(f.hive);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt'], ['w-b.txt', 'w-d.txt']]);
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-gate').map((e) => e.branches), [['w/a', 'w/c'], ['w/b', 'w/d']]);
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-verdict-used').map((e) => e.branch), ['w/c', 'w/d']);
  for (const b of branches) assert.equal(f.results[b].result?.ok, true, b);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-b.txt', 'w-d.txt']);
});

test('a screen verdict is dropped once the reviewer passed at the tip, and the done runs its real gate', async (t) => {
  const f = reviewFloor(t, ['w/a', 'w/c'], ['w/a', 'w/c']);
  f.duringFirstGate = () => f.passed.add('card-c');
  await drainedAll(f.hive);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-c.txt'], ['w-c.txt']]);
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-verdict-used').map((e) => e.branch), []);
  assert.deepEqual(f.logs.filter((e) => e.kind === 'camp-batch-verdict-screen-dropped').map((e) => e.branch), ['w/c']);
  assert.equal(f.results['w/c'].result?.ok, true);
});

test('unit: close then reopen -> no record. Each green kind (solo gate, cached batch verdict used, screen verdict, review-bound green opening a review) at count 2 -> record gone, next decline starts at 1', async (t) => {
  const rec = (b) => ({ queueDecline: { branch: b, head: 'f'.repeat(40), count: 2, at: new Date(Date.now() - 3600e3).toISOString() } });
  const f = reviewFloor(t, ['w/a', 'w/b', 'w/c', 'w/d', 'w/e'], ['w/a', 'w/c'], 'w-e.txt', { cardExtra: rec });
  await drainedAll(f.hive);
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) {
    assert.equal(f.results[b].result?.ok, true, b);
    assert.equal(f.card(`card-${b.slice(2)}`).queueDecline, undefined, `${b} green clears its record`);
  }
  assert.equal(f.results['w/e'].result?.ok, false);
  assert.equal(f.card('card-e').queueDecline?.count, 2, 'a red result keeps the record');
  const { queueDeclineRecord } = loadTs('src/main/hiveTypes.ts');
  assert.equal(queueDeclineRecord(f.card('card-a').queueDecline, 'w/a', 'f'.repeat(40), Date.now()).count, 1, 'next decline starts at 1');
  // The red card's record survives the gate; closing it drops it, and reopening does not bring it back.
  assert.equal(f.hive.patchTask('card-e', { status: 'closed' }), true);
  assert.equal(f.hive.patchTask('card-e', { status: 'todo' }), true);
  assert.equal(f.card('card-e').queueDecline, undefined, 'close then reopen -> no record');
});

test('a red batch halves the next window, a clean one grows it by one, down to the floor', async (t) => {
  const branches = Array.from({ length: 30 }, (_, i) => `w/r${String(i).padStart(2, '0')}`);
  const f = batchFloor(t, branches, 'w-r01.txt');
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drainedAll(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  const half = Math.floor(CAMP_BATCH_SIZE_MAX / 2);
  assert.deepEqual(batches.map((b) => [b.window, b.branches.length]), [[CAMP_BATCH_SIZE_MAX, CAMP_BATCH_SIZE_MAX], [half, half], [half + 1, 30 - CAMP_BATCH_SIZE_MAX - half]]);
  for (const b of branches) assert.equal(f.results[b].result?.ok, b !== 'w/r01', b);
  assert.ok(CAMP_BATCH_SIZE_MIN >= 2, 'a floor of one would turn batching off');
});

test('a done a batch declined is left out of later batches until its branch moves', async (t) => {
  const branches = ['w/a', 'w/b', 'w/c', 'w/d', 'w/e'];
  // The passed dones never land, so the declined one's cached verdict misses and it stays queued behind later heads.
  const f = batchFloor(t, branches, 'w-c.txt', { unmerged: branches });
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drainedAll(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.ok(batches.length >= 2, JSON.stringify(batches));
  assert.deepEqual(batches[0].declined, ['w/c']);
  for (const b of batches.slice(1)) assert.ok(!b.branches.slice(1).includes('w/c'), JSON.stringify(b));
  assert.equal(f.results['w/c'].result?.ok, false);
  for (const b of ['w/a', 'w/b', 'w/d', 'w/e']) assert.equal(f.results[b].result?.ok, true, b);
});

test('a declined done whose branch moved rejoins the next batch', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c'], 'w-b.txt', { unmerged: ['w/a', 'w/b', 'w/c'] });
  await drainedAll(f.hive);
  assert.equal(f.results['w/b'].result?.ok, false);
  // The worker fixes w/b; its new tip is green, so a later batch takes it in again.
  git(f.repo, 'checkout', '-q', 'w/b');
  git(f.repo, 'rm', '-q', 'w-b.txt');
  fs.writeFileSync(path.join(f.repo, 'w-b-fixed.txt'), 'fixed\n');
  git(f.repo, 'add', 'w-b-fixed.txt');
  git(f.repo, 'commit', '-qm', 'fix');
  git(f.repo, 'checkout', '-q', '-b', 'w/d', 'master');
  fs.writeFileSync(path.join(f.repo, 'w-d.txt'), 'd\n');
  git(f.repo, 'add', 'w-d.txt');
  git(f.repo, 'commit', '-qm', 'd');
  git(f.repo, 'checkout', '-q', 'master');
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  f.queue('w/d');
  f.queue('w/b');
  await drainedAll(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.deepEqual(batches.map((b) => b.branches), [['w/d', 'w/b']]);
  assert.equal(f.results['w/b'].result?.ok, true, JSON.stringify(f.results['w/b']));
});

test('early conflict runs in the same file resolve one at a time (card 853)', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/x', 'w/y', 'w/z'], null, { conflicting: ['w/x', 'w/y', 'w/z'] });
  f.hive.gateConflictResolver = async () => ({ ok: false, reason: 'stub', files: [], rounds: 0, durationMs: 0 });
  const real = f.hive.resolveConflictAtGate.bind(f.hive);
  let active = 0, peak = 0, seen = 0;
  f.hive.resolveConflictAtGate = async (plan, prepared, ...rest) => {
    active++; seen++; peak = Math.max(peak, active);
    // Hold the run open across event-loop turns so an overlapping second run would show up in peak; no wall clock.
    for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
    try { return await real(plan, prepared, ...rest); } finally { active--; }
  };
  for (;;) { await drainedAll(f.hive); const c = f.hive.earlyConflictChain; await c; if (c === f.hive.earlyConflictChain) break; }
  assert.ok(seen >= 3, 'every conflicting done was resolved or sent back');
  assert.equal(peak, 1, 'at most one early conflict run at a time');
});
