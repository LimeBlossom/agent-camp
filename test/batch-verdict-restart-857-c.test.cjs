'use strict';

// Part 3 of the 857 batch-verdict restart tests (verdicts that survive a restart); the contract and shared fixture are in the first part and test-support/batch-verdict-restart-857-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tick, SLOW_GATE_MS, settle, until, untilTrue, floor, used, skipped, heldFloor, controllerFixture, closeFixture, externalDrain, externalQuit } = require('../test-support/batch-verdict-restart-857-fixture.cjs');

// ── batch-verdicts.json: what survives a restart ─────────────────────────────────────────────────────────────────

test('batch verdicts survive a restart and the next head job reports camp-batch-verdict-used', async (t) => {
  const f = floor(t, { holdAfter: 'w/a', slowGateMs: SLOW_GATE_MS });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await untilTrue(() => one.settled['w/a']);
  assert.deepEqual(one.gates.length, 1, 'one gate ran the whole batch');
  assert.equal(f.saved().verdicts.length, 2, 'the verdicts for w/b and w/c were saved to batch-verdicts.json');
  // Camp restarts here: a new process reads the file, the head job of the next batch takes the cached verdict.
  const two = f.newHive();
  two.queue('w/b');
  two.queue('w/c');
  await untilTrue(() => two.settled['w/b'] && two.settled['w/c']);
  assert.equal(two.gates.length, 0, 'no gate ran after the restart: ' + JSON.stringify(two.gates));
  assert.equal(used(two).length, 2, JSON.stringify(two.logs.map((e) => e.kind)));
  assert.equal(two.results['w/b'].result?.ok, true);
  assert.equal(two.results['w/c'].result?.ok, true);
});

test('a decline saved with its base before card 877 still keeps the tip out of batches', async (t) => {
  const f = floor(t, { slowGateMs: SLOW_GATE_MS });
  fs.writeFileSync(f.file, JSON.stringify({ version: 1, verdicts: [], declined: [f.repo + '\0' + f.tip('w/b') + '\0' + 'f'.repeat(40)] }));
  const hive = f.newHive();
  hive.queue('w/d');
  hive.queue('w/b');
  await settle(hive);
  assert.deepEqual(skipped(hive).map((e) => e.branches), [['w/b']], JSON.stringify(hive.logs.map((e) => e.kind)));
});

test('an unreadable batch-verdicts file logs batch-verdicts-load-failed and starts empty', async (t) => {
  for (const content of ['{not json', JSON.stringify({ version: 2, verdicts: [], declined: [] })]) {
    const f = floor(t, { slowGateMs: SLOW_GATE_MS });
    fs.writeFileSync(f.file, content);
    const hive = f.newHive();
    for (const b of ['w/a', 'w/b']) hive.queue(b);
    await settle(hive);
    assert.equal(hive.logs.filter((e) => e.kind === 'batch-verdicts-load-failed').length, 1, content);
    assert.equal(hive.gates.length, 1, 'a fresh batch runs its own gate');
    assert.equal(hive.results['w/a'].result?.ok, true);
    assert.equal(f.saved().version, 1, 'the next save replaces the bad file');
  }
});

