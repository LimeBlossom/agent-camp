'use strict';

// Split out of test/batch-verdict-landing-931.test.cjs by section (gt lane, re-gate and saved-green wait tests): the
// file hit the gate's 120s per-file cap under load. Test bodies are verbatim; the floor lives in
// test-support/batch-verdict-landing-931-fixture.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { until, floor, greenInReview, batchOfThree, case8 } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

test('gt lane reads only its own expectation', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  f.hive.gtBatchExpect.set(`camp\0${f.repo}\0w/b`, { tip: 'f'.repeat(40), base: 'f'.repeat(40), priorTips: [] });
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), ['w/b:head-not-merged']);
  assert.deepEqual(f.missed(), []);
});

test('gt lane logs gt-batch-verdict-missed', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.equal(f.kinds('gt-batch-verdict-missed').length, 1);
  assert.equal(f.kinds('camp-batch-verdict-missed').length, 0);
});

test('later batch replaces the expectation', async (t) => {
  const f = await batchOfThree(t);
  const first = f.expect('w/c');
  assert.ok(first);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  const second = f.expect('w/c');
  assert.notDeepEqual(second, first, 'w/b ran its own batch over w/b and w/c');
  f.settle('w/b', 'declined');
  await until(() => f.results['w/c']);
  assert.deepEqual(f.missed().filter((m) => m.startsWith('w/c:')), ['w/c:head-not-merged']);
});

test('review-deferred done keeps its expectation', case8('review-deferred', true));

test('re-queued done logs base-moved from its kept expectation', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.commitOn('master', 'raced-in.txt'); // the target moved at merge time
  f.settle('w/b', 'requeued');
  assert.ok(f.expect('w/b'), 'kept across the re-queue');
  f.queue('w/b', { full: f.fulls['w/b'] });
  await until(() => f.missed().length === 1);
  assert.deepEqual(f.missed(), ['w/b:base-moved']);
});

// ---------------------------------------------------------------- gtBatchVerdicts

test('gt batch lane still uses its verdicts', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
  await until(() => f.results['w/a']);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1);
  assert.deepEqual(f.kinds('gt-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c']);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), []);
});

// ---------------------------------------------------------------- re-gate after a broken chain (11:58 pm 2026-12-13 live sequence)

test('verdict miss re-gates only the batch siblings still queued', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c', 'w/d', 'w/y', 'w/z'], { red: ['w-z.txt'] });
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) f.queue(b);
  await until(() => f.results['w/a']);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  // Dones that arrive after the batch ran, one of them red.
  f.queue('w/y');
  f.queue('w/z');
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'declined'); // stopped at its merge review after the batch accepted it
  await until(() => f.results['w/c']);
  assert.deepEqual(f.missed(), ['w/c:head-not-merged']);
  assert.equal(f.gates.length, 2, JSON.stringify(f.gates));
  assert.deepEqual(f.gates[1], ['w-a.txt', 'w-c.txt', 'w-d.txt']);
  assert.equal(f.results['w/c'].result.ok, true);
  f.merge('w/c');
  await until(() => f.results['w/d']);
  assert.equal(f.gates.length, 2, 'w/d lands on the re-gate verdict: ' + JSON.stringify(f.gates));
  assert.ok(f.kinds('camp-batch-verdict-used').some((e) => e.branch === 'w/d' && e.ok));
});

test('a done no batch covered still batches the whole queue', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c'], {});
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-b.txt', 'w-c.txt']]);
});

// Card 826: a saved-green landing moved the target under a running batch gate, so the gate's green head re-queued and
// its batch ran again. The saved-green merge now waits for the suite job in flight in its lane and for that job's landing.
test('saved green merge waits for the suite job in flight before it lands', async (t) => {
  const f = await greenInReview(t);
  let release;
  const gate = new Promise((r) => { release = r; });
  const run = f.hive.campSuiteRunner;
  f.hive.campSuiteRunner = async (plan) => { await gate; return run(plan); };
  t.after(() => release());
  try {
  f.queue('w/b');
  await until(() => f.started('w/b') === 1);
  let landedA = 0;
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.replay', onResult: () => { landedA++; } });
  await until(() => f.kinds('suite-lane-held').length === 1);
  assert.equal(await f.inFlight(), 'pending', 'w/b is under test');
  assert.equal(landedA, 0, 'the saved-green merge waits while w/b is under test');
  release();
  await until(() => f.results['w/b']);
  assert.equal(await f.inFlight(), 'pending', 'w/b\'s landing is open');
  assert.equal(landedA, 0, 'the saved-green merge waits for w/b to land');
  f.merge('w/b');
  await until(() => landedA === 1);
  assert.ok(f.kinds('suite-lane-held-waited').some((e) => e.branch === 'w/a'), 'the wait is logged: ' + JSON.stringify(f.logs.map((e) => e.kind)));
  } catch (error) {
    release();
    // The original error (its expected/actual and stack) is rethrown with the floor's log rows added to its message.
    error.message += '\nlogs: ' + JSON.stringify(f.logs.map((e) => `${e.kind} ${e.branch ?? ''}`));
    throw error;
  }
});
