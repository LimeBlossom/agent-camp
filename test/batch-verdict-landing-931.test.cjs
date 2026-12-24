'use strict';

// Card task-20261214013047-931: a done a batch gate accepted merges on that verdict instead of running a second full
// suite from the back of the queue. Real git, real HiveManager, no routing child. Each test title carries the Test text
// of one design row (design rev 9).
//
// Contract these tests pin (the implement step adds it):
// - queueCampSuite(plan, isCurrent, onResult, workerIdle, meta, onGateFailure): meta may carry {cardId, full,
//   replay}. onResult may return a promise; run() holds its lane on it (as holdSuiteLaneFor does) so the next job does
//   not read the target until it settles.
// - suiteLandingWait(full, ctx) -> Promise, ctx {gtLane, repo, target, branch, cardId, evidence}; suiteLandingWaits: Map.
//   settleSuiteLanding(full, outcome), outcome one of merged | declined | failed | held-for-boss | reviewer |
//   review-deferred | requeued | gate-held | gate-dropped | infra-unknown | file-gone. Bound: campSuiteJobBoundMs,
//   logs suite-lane-hold-expired {full}. A new wait for the same full settles the old one.
// - reviewer | review-deferred while batchLandingOrder.get(gtLane) is non-empty moves the hold to batchReviewHolds
//   (key `${cardId}\0${branch}`), logs suite-lane-review-hold {id, branch, head}; every release logs
//   suite-lane-review-hold-released {id, reason}; bound batchReviewHoldMs (BATCH_REVIEW_HOLD_MS) logs
//   suite-lane-review-hold-expired. A later queueCampSuite for the same card and branch releases it.
// - clearBranchQueueState(branch, cardId, reason) logs suite-queue-state-dropped {branch, card, reason}. The end of
//   routeOnce sweeps: vanished outbox files (file-gone), closed / reassigned / escalated cards, closed review cards with
//   no review-accepted replay file, moved review-hold heads.
// - campSuiteSeqByBranch: Map `${repo}\0${target}\0${branch}` -> {seq, cardId, head}; suite-queued `position` is the seq.
// - gtBatchExpect: Map `${lane}\0${repo}\0${branch}` (lane 'camp' or 'gt') -> {tip, base, priorTips, batch, accepted}. A covered done
//   that misses its verdict logs camp-batch-verdict-missed / gt-batch-verdict-missed {branch, reason}.
// - saveGreenSuite also writes suite-green.json row `${repo}\0${base}\0${head}` -> {line, candidate, branch, cardId,
//   assignee, tier}. A done whose branch tip and target tip match a row merges with no suite job (suite-lane-held
//   {id, branch, via: 'saved-green'}); a failed check logs suite-green-head-skipped {branch, reason}.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { until, cardOf, floor, batchOfThree, reviewHeld, case1, savedGreenReplay, case2 } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

test('declined done releases the suite lane', case1('declined'));

test('gate-held done releases the suite lane (gate-held and gate-dropped)', async (t) => {
  for (const outcome of ['gate-held', 'gate-dropped']) {
    const f = await batchOfThree(t);
    f.settle('w/a', outcome);
    await until(() => f.started('w/b') === 1);
  }
});

test('restarted Camp starts with no lane hold', async (t) => {
  const f = await batchOfThree(t);
  const g = f.restart();
  assert.equal(g.hive.suiteLandingWaits.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
});

test('gt lane holds until its merge lands', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  assert.equal(await f.laneHeld(true), 'pending', 'w/a\'s landing holds the gt lane');
  assert.equal(f.started('w/b'), 0);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.equal(f.kinds('gt-batch-verdict-used').length, 1);
});

test('a merge that takes the gt lane while the next job already waits still lands before that job starts', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  let landed;
  f.hive.holdSuiteLaneFor(true, new Promise((r) => { landed = r; }));
  f.merge('w/a');
  assert.equal(await f.laneHeld(true), 'pending');
  assert.equal(f.started('w/b'), 0, 'w/b would test against the target from before the merge');
  landed();
  await until(() => f.results['w/b']);
});

test('saved green merge holds the suite lane until it lands', async (t) => {
  const f = await savedGreenReplay(t);
  assert.equal(await f.laneHeld(), 'pending', 'the saved-green merge holds the lane');
  assert.equal(f.gates.length, f.gatesBefore, 'no second suite for the replay');
  assert.equal(f.started('w/b'), 0, 'w/b waits for the replay to land');
  f.merge('w/a');
  await until(() => f.started('w/b') === 1);
});

test('saved green decline releases the suite lane', case2('declined'));

test('saved green gate-dropped releases the suite lane', case2('gate-dropped'));

test('saved green vanished done releases the suite lane', async (t) => {
  const f = await savedGreenReplay(t);
  fs.rmSync(f.fulls['w/a']);
  f.sweep();
  await until(() => f.started('w/b') === 1);
});

test('restarted Camp holds no saved green lane', async (t) => {
  const f = await savedGreenReplay(t);
  const g = f.restart();
  assert.equal(g.hive.suiteLandingWaits.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
});

test('saved green reviewer-routed moves to a review hold', async (t) => {
  const f = await savedGreenReplay(t);
  f.hive.batchLandingOrder.set(false, ['w/b']);
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  assert.equal(await f.laneHeld(), 'pending', 'the review hold keeps the lane');
  assert.equal(f.started('w/b'), 0, 'the lane is now held by the review hold');
  f.queue('w/a', { replay: true }); // the accept replays: same card and branch settles the review hold
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
});

test('closed review releases the review hold', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.sweep();
  await f.hive.routeSettled();
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 0, 'open review: the hold stays');
  assert.equal(await f.laneHeld(), 'pending');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  await until(() => f.started('w/b') === 1);
});

test('restart replay runs without a review hold', async (t) => {
  const f = await reviewHeld(t);
  const g = f.restart();
  assert.equal(g.hive.batchReviewHolds.size, 0);
  g.queue('w/a', { replay: true, wait: false });
  g.queue('w/b', { wait: false });
  await until(() => g.started('w/b') === 1 || g.results['w/b']);
});
