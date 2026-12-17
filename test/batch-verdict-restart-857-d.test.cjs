'use strict';

// Part 4 of the 857 batch-verdict restart tests (verdicts and declines at shutdown, split out to stay under the 120s file cap); the contract and shared fixture are in the first part and test-support/batch-verdict-restart-857-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tick, SLOW_GATE_MS, settle, until, untilTrue, floor, used, skipped, heldFloor, controllerFixture, closeFixture, externalDrain, externalQuit } = require('../test-support/batch-verdict-restart-857-fixture.cjs');


test('a batch verdict from a gate killed at shutdown is not saved', async (t) => {
  // Control: the same batch saves its verdicts when Camp is not quitting.
  const control = floor(t, { unmerged: ['w/a'], slowGateMs: SLOW_GATE_MS });
  const alive = control.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) alive.queue(b);
  await settle(alive);
  assert.equal(control.saved().verdicts.length, 2, 'control: a live gate saves its verdicts');
  const f = floor(t, { unmerged: ['w/a'], red: ['w-b.txt'], slowGateMs: SLOW_GATE_MS, onGate: (hive) => { hive.quitting = true; } });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await untilTrue(() => one.results['w/a'] && one.results['w/c']);
  assert.equal(one.quitting, true);
  assert.equal(one.gtBatchVerdicts.size, 0, 'nothing remembered from a gate killed at shutdown');
  assert.equal(one.batchDeclinedTips.size, 0, 'nothing declined from a gate killed at shutdown');
  assert.deepEqual(f.saved().verdicts, []);
  assert.deepEqual(f.saved().declined, []);
});

test('a red batch verdict with no named failing tests stays out of the file after a later green save and its tip is batched again (card 877)', async (t) => {
  // Order: a (master, batch with b and c, b red without named tests), x/1 and x/2 on dev (a green batch that saves the
  // whole maps), then b and c. The lane is held after x/1, so the red verdict is still unconsumed in memory.
  const f = floor(t, { unmerged: ['w/a'], red: ['w-b.txt'], named: false, holdAfter: 'x/1', slowGateMs: SLOW_GATE_MS });
  const one = f.newHive();
  one.queue('w/a');
  one.queue('x/1', 'dev');
  one.queue('x/2', 'dev');
  one.queue('w/b');
  one.queue('w/c');
  await untilTrue(() => one.settled['x/1']);
  assert.equal(one.settled['x/1'], true, 'the green dev batch ran');
  const saved = f.saved();
  assert.ok(saved.verdicts.length >= 1, 'the green batch saved something: the control for the filter');
  for (const [, verdict] of saved.verdicts) assert.ok(verdict.ok || verdict.failing?.length, 'no unnamed red in the file: ' + JSON.stringify(verdict));
  assert.ok(!saved.declined.includes(f.repo + '\0' + f.tip('w/b')), 'an unnamed red is kept in memory only, not saved as declined');
  const two = f.newHive();
  two.queue('w/d');
  two.queue('w/b');
  await settle(two);
  assert.deepEqual(skipped(two), [], 'w/b is not skipped: ' + JSON.stringify(two.logs.map((e) => e.kind)));
});

