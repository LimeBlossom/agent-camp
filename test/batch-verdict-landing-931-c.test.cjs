'use strict';

// Part 3 of 3 of batch-verdict-landing-931.test.cjs; the contract and shared fixture are in the first part and test-support/batch-verdict-landing-931-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { until, manualTimers, cardOf, floor, greenInReview, batchOfThree, reviewHeld, case1, savedGreenReplay, case2, case3, case4, case5, aThenD, case6, case8 } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

const { BATCH_REVIEW_HOLD_MS } = loadTs('src/main/hiveTypes.ts');

// ---------------------------------------------------------------- suiteLandingWaits

test('next job waits for the previous merge to land', async (t) => {
  const f = await batchOfThree(t);
  assert.equal(await f.laneHeld(), 'pending', 'w/a\'s merge holds the lane');
  assert.equal(f.started('w/b'), 0, 'w/b must not read the target while w/a merges');
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.deepEqual(f.kinds('camp-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c']);
});

test('failed suite releases the suite lane', case1('failed'));

test('requeued done releases the suite lane', case1('requeued'));

test('reviewer-routed done releases the suite lane', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.queue('w/b'); // queued after w/a's gate: no batch order covers it
  assert.equal(await f.laneHeld(), 'pending', 'w/a\'s landing holds the lane');
  assert.equal(f.started('w/b'), 0);
  f.settle('w/a', 'reviewer');
  await until(() => f.started('w/b') === 1);
  assert.equal(f.kinds('suite-lane-review-hold').length, 0, 'no batch order: no review hold');
});

test('vanished done releases the suite lane', async (t) => {
  const f = await batchOfThree(t);
  fs.rmSync(f.fulls['w/a']);
  f.sweep();
  await until(() => f.started('w/b') === 1);
  assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a' && e.reason === 'file-gone'));
});

test('card change during merge eval releases the suite lane', async (t) => {
  const f = await batchOfThree(t);
  f.patchCard(cardOf('w/a'), { assignee: 'w2' });
  f.sweep();
  await f.hive.routeSettled();
  assert.equal(await f.laneHeld(), 'pending', 'the merge child is still running: the sweep does not release its lane');
  assert.equal(f.started('w/b'), 0, 'the merge child is still running: the sweep does not release its lane');
  f.settle('w/a', 'declined'); // the child answers; the routing finally settles
  await until(() => f.started('w/b') === 1);
});

// The no-expiry and stale-timer cases of both bounds run on a fake clock in test/suite-landing-clock-931.test.cjs.
test('lane hold expires after the job bound', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  const clock = manualTimers();
  f.hive.landingTimers = clock;
  f.hive.campSuiteJobBoundMs = 150;
  f.queue('w/a'); f.queue('w/b');
  await until(() => f.results['w/a'] && clock.pending() === 1);
  assert.equal(f.started('w/b'), 0, 'the lane is held until the bound passes');
  clock.advance(150);
  await until(() => f.started('w/b') === 1);
  assert.equal(f.kinds('suite-lane-hold-expired').length, 1);
});

test('second wait for the same done settles the first', async (t) => {
  const f = floor(t, []);
  const ctx = { gtLane: false, repo: f.repo, target: 'master', branch: 'w/x', cardId: 'card-x', evidence: { candidate: 'h' } };
  const first = f.hive.suiteLandingWait('/o/done.json', ctx);
  const second = f.hive.suiteLandingWait('/o/done.json', ctx);
  let secondSettled = false;
  second.then(() => { secondSettled = true; });
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondSettled, false);
  f.hive.settleSuiteLanding('/o/done.json', 'merged');
});

test('review replay merge holds the next job', async (t) => {
  const f = await savedGreenReplay(t);
  assert.equal(await f.laneHeld(), 'pending', 'the replay\'s merge holds the lane');
  assert.equal(f.started('w/b'), 0);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.ok(f.gates.at(-1).includes('w-a.txt'), 'w/b ran on the target with w/a landed');
});

test('saved green held-for-Boss releases the suite lane', case2('held-for-boss'));

test('saved green card change releases the suite lane', async (t) => {
  const f = await savedGreenReplay(t);
  f.patchCard(cardOf('w/a'), { escalation: { reason: 'r', by: 'boss', at: new Date().toISOString(), tier: 'top' } });
  f.sweep();
  f.settle('w/a', 'declined');
  await until(() => f.started('w/b') === 1);
});

// ---------------------------------------------------------------- batchReviewHolds

test('head review round keeps the batch verdicts', async (t) => {
  const f = await reviewHeld(t);
  assert.equal(await f.laneHeld(), 'pending', 'the head review holds the lane');
  assert.equal(f.started('w/b'), 0, 'covered dones wait for the head review');
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.replay' });
  await until(() => f.results['w/a'] && f.kinds('suite-lane-held').length === 1);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1, 'one suite for all three: ' + JSON.stringify(f.gates));
  assert.deepEqual(f.kinds('camp-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c']);
});

test('accept at a new tip releases the review hold', async (t) => {
  const f = await reviewHeld(t);
  f.commitOn('w/a', 'fix.txt');
  f.queue('w/a', { replay: true });
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1 && f.queuedAt('w/a').length === 2);
  assert.deepEqual(f.queuedAt('w/a'), [1, 1], 'the replay keeps its earlier place');
});

test('merging the held card releases the review hold before its bound', async (t) => {
  const f = await reviewHeld(t);
  assert.equal(f.started('w/b'), 0, 'the hold keeps the lane');
  f.hive.recordAutoMergeSuccess('w1', 'god', { repo: f.repo, branch: 'w/a', head: f.tip('w/a'), target: 'master', testLine: 'green', cardId: cardOf('w/a') });
  await until(() => f.kinds('suite-lane-review-hold-released').some((e) => e.reason === 'merged') && f.started('w/b') === 1);
  assert.equal(f.kinds('suite-lane-review-hold-expired').length, 0);
  assert.equal(f.hive.batchReviewHolds.size, 0);
});

test('review hold expires after its bound', async (t) => {
  assert.equal(BATCH_REVIEW_HOLD_MS, 20 * 60_000);
  const f = await batchOfThree(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  const clock = manualTimers();
  f.hive.landingTimers = clock;
  f.hive.batchReviewHoldMs = 120;
  f.settle('w/a', 'reviewer');
  await until(() => clock.pending() === 1);
  assert.equal(f.started('w/b'), 0, 'the review hold keeps the lane until its bound');
  clock.advance(120);
  await until(() => f.kinds('suite-lane-review-hold-expired').length === 1);
  await until(() => f.started('w/b') === 1);
});

test('review hold ignores other dones', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.queue('w/b', { card: 'card-other', wait: false }); // another card
  f.queue('w/c', { card: cardOf('w/a'), wait: false }); // same card, another branch
  assert.equal(await f.laneHeld(), 'pending', 'the review hold still keeps the lane');
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 0);
});

test('second review hold supersedes the first', async (t) => {
  const f = await reviewHeld(t);
  const ctx = { gtLane: false, repo: f.repo, target: 'master', branch: 'w/a', cardId: cardOf('w/a'), evidence: { candidate: f.tip('w/a') } };
  f.hive.batchLandingOrder.set(false, ['w/b', 'w/c']);
  f.hive.suiteLandingWait('/o/second.json', ctx);
  f.hive.settleSuiteLanding('/o/second.json', 'review-deferred');
  await until(() => f.kinds('suite-lane-review-hold-released').some((e) => e.reason === 'superseded'));
  assert.equal(f.hive.batchReviewHolds.size, 1);
});

test('moved head queues a normal suite job', case3('head-moved', (f) => { f.commitOn('w/a', 'more.txt'); }));

test('settled branch drops its head rows', case4('merged', false));

test('gate-dropped done drops its head rows', case4('gate-dropped', false));

test('settled branch drops its head rows on decline too', async (t) => {
  const f = floor(t, ['w/a']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'declined');
  assert.equal(f.headRows('w/a').length, 0);
});

test('closed card drops its head rows', case5({ status: 'done' }, 'closed'));

test('reassigned card drops its head rows', case5({ assignee: 'w2' }, 'reassigned'));

test('restart sweep drops stale head rows', async (t) => {
  const f = await greenInReview(t);
  f.patchCard(cardOf('w/a'), { assignee: 'w9' }); // while Camp was down
  const g = f.restart();
  g.sweep();
  assert.equal(g.headRows('w/a').length, 0);
});

test('merged head replay reuses no head row', async (t) => {
  const f = await greenInReview(t);
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.r' });
  await until(() => f.kinds('suite-lane-held').length === 1);
  f.merge('w/a');
  const queued = () => f.kinds('suite-queued').filter((e) => e.branch === 'w/a').length;
  const before = queued();
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.again' });
  // Either route logs one suite-queued row once the replay is decided (the saved-green route after its setImmediate check).
  await until(() => queued() === before + 1);
  assert.equal(f.kinds('suite-lane-held').length, 1, 'no second saved-green merge');
});

const startOrder = (f) => f.kinds('suite-started').map((e) => e.branch);

test('requeued done keeps its earlier place', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'requeued');
  f.queue('w/a', { wait: false });
  await until(() => startOrder(f).length === 3);
  assert.deepEqual(f.queuedAt('w/a'), [1, 1]);
  assert.deepEqual(startOrder(f), ['w/a', 'w/a', 'w/d']);
});

test('review replay keeps its earlier place', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'reviewer');
  f.commitOn('w/a', 'review-fix.txt');
  f.queue('w/a', { replay: true });
  // The saved-green check runs after the routing pass (card 3045): the replay queues once it answers.
  await until(() => f.queuedAt('w/a').length === 2);
  assert.deepEqual(f.queuedAt('w/a'), [1, 1]);
});

test('new work on a branch queues at the back', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'requeued');
  f.commitOn('w/a', 'new-work.txt');
  f.queue('w/a');
  // queueCampSuite checks saved-green rows asynchronously (card 3045), so suite-queued lands on a later tick.
  await until(() => f.queuedAt('w/a').length === 2);
  assert.ok(f.queuedAt('w/a')[1] > f.queuedAt('w/d')[0], JSON.stringify(f.kinds('suite-queued')));
});

test('settled branch forgets its queue place', async (t) => {
  const f = await aThenD(t);
  assert.ok(f.seq('w/a'));
  f.merge('w/a');
  assert.equal(f.seq('w/a'), undefined);
});

test('closed card forgets its queue place', case6({ status: 'done' }, 'closed'));

test('stale batch expectation logs nothing', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  assert.equal(f.expect('w/b'), undefined, 'cleared on settle');
  f.commitOn('w/b', 'follow-up.txt');
  f.queue('w/b', { wait: false });
  await until(() => f.results['w/c']);
  f.merge('w/c');
  await until(() => f.kinds('suite-started').filter((e) => e.branch === 'w/b').length === 2);
  await until(() => f.kinds('suite-finished').filter((e) => e.branch === 'w/b').length === 2);
  assert.deepEqual(f.missed(), []);
});

test('camp settle leaves the gt expectation', async (t) => {
  const f = await batchOfThree(t);
  const gtEntry = { tip: 'f'.repeat(40), base: 'f'.repeat(40), priorTips: [] };
  f.hive.gtBatchExpect.set(`gt\0${f.repo}\0w/b`, gtEntry);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  assert.equal(f.expect('w/b'), undefined);
  assert.deepEqual(f.expect('w/b', 'gt'), gtEntry);
});

for (const [label, change] of [
  ['closed', (f) => f.patchCard(cardOf('w/c'), { status: 'done' })],
  ['reassigned', (f) => f.patchCard(cardOf('w/c'), { assignee: 'w2' })],
  ['escalated', (f) => f.patchCard(cardOf('w/c'), { escalation: { reason: 'r', by: 'boss', at: '2026-12-14T00:00:00.000Z', tier: 'top' } })]
]) {
  test(`changed card clears its expectation (${label})`, async (t) => {
    const f = await batchOfThree(t);
    assert.ok(f.expect('w/c'));
    change(f);
    f.sweep();
    assert.equal(f.expect('w/c'), undefined);
  });
}

test('infra-unknown retry keeps its expectation', case8('infra-unknown', true));

test('replayed done reads its kept expectation', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'reviewer');
  assert.ok(f.expect('w/b'));
  f.commitOn('w/b', 'review-fix.txt');
  f.queue('w/b', { replay: true, full: f.fulls['w/b'] + '.r' });
  await until(() => f.missed().length === 1);
  assert.deepEqual(f.missed(), ['w/b:head-moved']);
});

test('verdict miss with no siblings left runs the done alone', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c', 'w/y'], {});
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  f.queue('w/y');
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'declined');
  await until(() => f.results['w/c']);
  assert.deepEqual(f.gates.slice(1), [['w-b.txt', 'w-c.txt'], ['w-c.txt']]);
});
