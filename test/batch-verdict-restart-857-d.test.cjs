'use strict';

// Part 4 of the 857 batch-verdict restart tests (verdicts and declines at shutdown, split out to stay under the 120s file cap); the contract and shared fixture are in the first part and test-support/batch-verdict-restart-857-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { settle, until, floor, used, skipped, heldFloor, controllerFixture, closeFixture, externalDrain, externalQuit } = require('../test-support/batch-verdict-restart-857-fixture.cjs');
const batches = (hive) => hive.logs.filter((e) => e.kind === 'camp-batch-gate');

test('a batch verdict from a gate killed at shutdown is not saved', async (t) => {
  // Control: the same batch saves its verdicts when Camp is not quitting.
  const control = floor(t, { unmerged: ['w/a'] });
  const alive = control.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) alive.queue(b);
  await settle(alive);
  assert.equal(control.saved().verdicts.length, 2, 'control: a live gate saves its verdicts');
  const f = floor(t, { unmerged: ['w/a'], red: ['w-b.txt'], onGate: (hive) => { hive.quitting = true; } });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.results['w/a'] && one.results['w/c']);
  assert.equal(one.quitting, true);
  assert.equal(one.gtBatchVerdicts.size, 0, 'nothing remembered from a gate killed at shutdown');
  assert.equal(one.batchDeclinedTips.size, 0, 'nothing declined from a gate killed at shutdown');
  assert.deepEqual(f.saved().verdicts, []);
  assert.deepEqual(f.saved().declined, []);
});

test('a red batch verdict with no named failing tests stays out of the file after a later green save and its tip is batched again (card 877)', async (t) => {
  // The master batch of w/a..w/d is red on w-c and names the failing test only when w-d is in the tree, so w/c alone is
  // declined with no names. The dev gate waits for w/a, so its green batch saves the whole maps after that red.
  const f = floor(t, { unmerged: ['w/a'], red: ['w-c.txt'], holdAfter: 'x/1' });
  const one = f.newHive();
  const inner = one.campSuiteRunner;
  one.campSuiteRunner = async (plan) => {
    if (plan.target === 'dev') await one.whenSettled('w/a');
    const result = await inner(plan);
    if (result.ok || f.git('ls-tree', '--name-only', plan.candidate).split('\n').includes('w-d.txt')) return result;
    return { ok: false, reason: 'gate timed out', failing: [] };
  };
  one.queue('w/a');
  one.queue('x/1', 'dev');
  one.queue('x/2', 'dev');
  for (const b of ['w/b', 'w/c', 'w/d']) one.queue(b);
  await until(() => one.settled['w/a'] && one.settled['x/1']);
  // Nothing hive one still runs can write the file from here on.
  one.quitting = true;
  const master = batches(one).filter((e) => e.target === 'master');
  assert.deepEqual(master.map((e) => e.declined), [['w/c']], 'the unnamed red was declined: ' + JSON.stringify(master));
  const saved = f.saved();
  assert.ok(saved.verdicts.length >= 1, 'the green batch saved something: the control for the filter');
  for (const [, verdict] of saved.verdicts) assert.ok(verdict.ok || verdict.failing?.length, 'no unnamed red in the file: ' + JSON.stringify(verdict));
  assert.ok(!saved.declined.includes(f.repo + '\0' + f.tip('w/c')), 'an unnamed red is kept in memory only, not saved as declined');
  const two = f.newHive();
  two.queue('w/b');
  two.queue('w/c');
  await settle(two);
  assert.deepEqual(skipped(two), [], 'w/c is not skipped: ' + JSON.stringify(two.logs.map((e) => e.kind)));
});
