'use strict';

// Card 931 landing timers on an injected clock (camp-suite-unit-rewrite-batches, batch 1): the lane wait's job bound
// and the batch review hold's bound run on hive.landingTimers, so these checks advance a fake clock instead of sleeping.
// test/batch-verdict-landing-931.test.cjs keeps one real-timer expiry per bound as the adapter's integration test.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const landing = loadTs('src/main/hiveSuiteLanding.ts');
const { BATCH_REVIEW_HOLD_MS } = loadTs('src/main/hiveTypes.ts');

/** A manual clock: armed callbacks fire only when advance() passes their deadline. */
function fakeTimers() {
  let now = 0;
  let next = 1;
  const armed = new Map();
  return {
    set(fn, ms) { const id = next++; armed.set(id, { at: now + ms, fn }); return id; },
    clear(id) { armed.delete(id); },
    pending: () => armed.size,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...armed.entries()].filter(([, e]) => e.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        armed.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
  };
}

/** The HiveManager state the landing functions read, with no disk, git or real timer behind it. */
function fakeHive() {
  const log = [];
  const timers = fakeTimers();
  const hive = {
    landingTimers: timers,
    campSuiteJobBoundMs: 1000,
    batchReviewHoldMs: BATCH_REVIEW_HOLD_MS,
    suiteLandingWaits: new Map(),
    suiteLandingCtx: new Map(),
    suiteLandingToken: 0,
    batchReviewHolds: new Map(),
    batchLandingOrder: new Map(),
    queuedBranchCards: new Map(),
    campSuiteSeqByBranch: new Map(),
    gtBatchExpect: new Map(),
    cleared: [],
    appendLog(row) { log.push(row); },
    clearBranchQueueState(branch, cardId, outcome) { hive.cleared.push({ branch, cardId, outcome }); },
    suiteLandingWait(...a) { return landing.suiteLandingWait.call(hive, ...a); },
    settleSuiteLanding(...a) { return landing.settleSuiteLanding.call(hive, ...a); },
    releaseReviewHold(...a) { return landing.releaseReviewHold.call(hive, ...a); },
  };
  return { hive, timers, kinds: (k) => log.filter((r) => r.kind === k) };
}

const ctxOf = (branch, extra = {}) => ({ gtLane: false, repo: '/repo', target: 'master', branch, cardId: 'card-' + branch, evidence: { candidate: 'h-' + branch }, ...extra });
const track = (p) => { const s = { done: false }; p.then(() => { s.done = true; }); return s; };
const flush = () => new Promise((r) => setImmediate(r));

test('lane hold expires after the job bound', async () => {
  const f = fakeHive();
  f.hive.campSuiteJobBoundMs = 150;
  const s = track(f.hive.suiteLandingWait('done-a', ctxOf('w/a')));
  assert.equal(f.timers.pending(), 1, 'the wait arms its bound on the injected clock');
  f.timers.advance(149);
  await flush();
  assert.equal(s.done, false);
  assert.equal(f.kinds('suite-lane-hold-expired').length, 0);
  f.timers.advance(1);
  await flush();
  assert.equal(s.done, true);
  assert.deepEqual(f.kinds('suite-lane-hold-expired').map((r) => r.full), ['done-a']);
  assert.equal(f.hive.suiteLandingWaits.has('done-a'), false);
});

test('settled lane hold logs no expiry', async () => {
  const f = fakeHive();
  f.hive.campSuiteJobBoundMs = 100;
  const s = track(f.hive.suiteLandingWait('done-a', ctxOf('w/a')));
  assert.equal(f.timers.pending(), 1);
  f.hive.settleSuiteLanding('done-a', 'merged');
  assert.equal(f.timers.pending(), 0, 'the settle clears its timer');
  f.timers.advance(250);
  await flush();
  assert.equal(s.done, true);
  assert.equal(f.kinds('suite-lane-hold-expired').length, 0);
  assert.deepEqual(f.hive.cleared, [{ branch: 'w/a', cardId: 'card-w/a', outcome: 'merged' }]);
});

test('stale lane hold timer leaves a later wait held', async () => {
  const f = fakeHive();
  f.hive.campSuiteJobBoundMs = 200;
  f.hive.suiteLandingWait('done-a', ctxOf('w/a'));
  assert.equal(f.timers.pending(), 1);
  f.timers.advance(100);
  // The retry re-queue installs a later wait for the same outbox file while the first one's timer is still armed.
  f.hive.settleSuiteLanding('done-a', 'requeued');
  const s = track(f.hive.suiteLandingWait('done-a', ctxOf('w/a')));
  assert.equal(f.timers.pending(), 1);
  f.timers.advance(150); // past the first timer, before the second
  await flush();
  assert.equal(f.kinds('suite-lane-hold-expired').length, 0);
  assert.equal(f.hive.suiteLandingWaits.has('done-a'), true, 'the later wait is still held');
  assert.equal(s.done, false);
});

/** A done whose batch covered later dones, settled to its reviewer: the lane holds for its review round. */
function reviewHold(f, full, branch) {
  f.hive.batchLandingOrder.set(false, ['w/b', 'w/c']);
  const s = track(f.hive.suiteLandingWait(full, ctxOf(branch)));
  f.hive.settleSuiteLanding(full, 'reviewer');
  return s;
}

test('review hold expires after its bound', async () => {
  assert.equal(BATCH_REVIEW_HOLD_MS, 20 * 60_000);
  const f = fakeHive();
  f.hive.batchReviewHoldMs = 120;
  const s = reviewHold(f, 'done-a', 'w/a');
  assert.equal(f.kinds('suite-lane-review-hold').length, 1);
  assert.equal(f.timers.pending(), 1, 'the hold arms its bound on the injected clock');
  f.timers.advance(119);
  await flush();
  assert.equal(s.done, false);
  f.timers.advance(1);
  await flush();
  assert.equal(f.kinds('suite-lane-review-hold-expired').length, 1);
  assert.equal(s.done, true, 'the expired hold releases the lane');
  assert.equal(f.hive.batchReviewHolds.size, 0);
});

test('settled review hold logs no expiry', async () => {
  const f = fakeHive();
  f.hive.batchReviewHoldMs = 150;
  const s = reviewHold(f, 'done-a', 'w/a');
  assert.equal(f.timers.pending(), 1);
  f.hive.releaseReviewHold('card-w/a\0w/a', 'review-done');
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 1);
  assert.equal(f.timers.pending(), 0, 'the release clears its timer');
  f.timers.advance(300);
  await flush();
  assert.equal(s.done, true);
  assert.equal(f.kinds('suite-lane-review-hold-expired').length, 0);
});

test('stale review hold timer leaves a later hold alone', async () => {
  const f = fakeHive();
  f.hive.batchReviewHoldMs = 250;
  reviewHold(f, 'done-a', 'w/a');
  assert.equal(f.timers.pending(), 1);
  f.timers.advance(100);
  f.hive.releaseReviewHold('card-w/a\0w/a', 'replay'); // the replay settles hold 1
  const s = reviewHold(f, 'done-a.2', 'w/a'); // hold 2 for the same card and branch
  assert.equal(f.kinds('suite-lane-review-hold').length, 2);
  assert.equal(f.timers.pending(), 1);
  f.timers.advance(200); // hold 1's timer would have fired here
  await flush();
  assert.equal(f.kinds('suite-lane-review-hold-expired').length, 0);
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 1, 'hold 2 is still held');
  assert.equal(s.done, false);
});
