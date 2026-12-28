'use strict';

// Card 796: the landing outcome is read from state, never from a flag. 'review-pending' while the branch's pre-merge
// review is in flight (preMergeInFlight); 'merged' only when the candidate is on the target; 'declined' otherwise.
// Each row drives the real autoFfMergeOnDone, then settles as the router does, and asserts the queue-state drops.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const landing = loadTs('src/main/hiveSuiteLanding.ts');

const CAND = 'a'.repeat(40);
const ctx = { gtLane: false, repo: '/r', target: 'main', branch: 'b1', cardId: 'c1', head: CAND };

function fakeHive(onTarget) {
  const hive = {
    ffMergeDeps: { git: () => ({ status: onTarget() ? 0 : 1, stdout: '', stderr: '' }) },
    landingTimers: { set: () => 1, clear() {} },
    suiteLandingWaits: new Map(),
    suiteLandingCtx: new Map([['w/b1', ctx]]),
    batchLandingOrder: new Map(),
    queuedBranchCards: new Map(),
    campSuiteSeqByBranch: new Map(),
    gtBatchExpect: new Map(),
    cleared: [],
    clearBranchQueueState(branch, cardId, outcome) { hive.cleared.push(outcome); },
    settleSuiteLanding(...a) { return landing.settleSuiteLanding.call(hive, ...a); },
    settleReviewedLanding(...a) { return landing.settleReviewedLanding.call(hive, ...a); },
  };
  return hive;
}
const evidence = { repo: '/r', candidate: CAND, result: { ok: true } };
const done = { repo: '/r', branch: 'b1', head: CAND, target: 'main', cardId: 'c1' };
const autoMerge = loadTs('src/main/hiveAutoMerge.ts');
const doneMsg = { to: 'god', act: 'done', from: 'w' };
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

/** A hive whose merge child answered `ffResult`; `landed` is the target's real state, read through the git stub. */
function mergeHive({ review, inflight, ffResult, reviewLands }) {
  const state = { landed: !!ffResult.onTarget };
  const hive = fakeHive(() => state.landed);
  Object.assign(hive, {
    lastMergeFlowStarted: false, presetFfResult: { result: ffResult },
    mergeReviewer: review ? {} : null, preMergeInFlight: new Set(inflight ? ['/r\0b1'] : []), preMergeCloseRequested: new Set(),
    campSuiteJobBoundMs: 60000, gateHeldMs: () => 0, ledgerBatch: null, logs: [],
    registry: () => ({ godId: 'god', agents: { w: { name: 'w' } } }),
    openLedgerBatch() {}, ffDeps: () => ({}), wakeCardsForDone: () => [], writtenAtOf: () => 0, recordResolvedCampBranch() {},
    appendLog(e) { hive.logs.push(e.kind); }, holdSuiteLaneFor() {}, patchTask() {}, recordAutoMergeSuccess() {},
    runPreMergeReviewAndFinish: () => Promise.resolve().then(() => { if (reviewLands) state.landed = true; }),
  });
  return { hive, state };
}

const gatePass = { kind: 'passed', ok: true, repo: '/r', branch: 'b1', head: CAND, target: 'main', cardId: 'c1' };
const ffMerged = { ...gatePass, onTarget: true };

// answered: what the router hands suiteLandingOutcome (its ffAnswer); the in-place path has none and reads git.
const rows = [
  { name: 'immediate non-review merge', review: false, ffResult: ffMerged, answered: true, outcome: 'merged', dropped: ['merged'], after: ['merged'] },
  { name: 'non-review answer that did not move the target', review: false, ffResult: gatePass, answered: true, outcome: 'declined', dropped: ['declined'], after: ['declined'] },
  { name: 'review started, review merges', review: true, reviewLands: true, ffResult: gatePass, answered: true, outcome: 'review-pending', dropped: [], after: ['merged'] },
  { name: 'review started, review declines', review: true, ffResult: gatePass, answered: true, outcome: 'review-pending', dropped: [], after: ['declined'] },
  { name: 'review inflight replay with presetFfResult ok', review: true, inflight: true, ffResult: gatePass, answered: true, outcome: 'review-pending', dropped: [], after: ['declined'] },
  { name: 'in-place path with no preset, review started', review: true, ffResult: gatePass, answered: false, outcome: 'review-pending', dropped: [], after: ['declined'] },
  { name: 'in-place path with no preset, non-review merge', review: false, ffResult: ffMerged, answered: false, outcome: 'merged', dropped: ['merged'], after: ['merged'] },
];

for (const row of rows) {
  test(`landing outcome from state: ${row.name}`, async () => {
    const { hive } = mergeHive(row);
    const ffAnswer = row.answered ? hive.presetFfResult : null;
    autoMerge.autoFfMergeOnDone.call(hive, 'w', doneMsg, undefined, false, undefined);
    const outcome = landing.suiteLandingOutcome(hive, 'w/b1', evidence, ffAnswer);
    assert.equal(outcome, row.outcome);
    hive.settleSuiteLanding('w/b1', outcome);
    assert.deepEqual(hive.cleared, row.dropped, 'queue state at the routing answer');
    assert.equal(hive.suiteLandingCtx.has('w/b1'), row.dropped.length === 0, 'landing ctx kept only while the review is pending');
    await flush();
    // A review already running when the replay arrived ends on its own run: its .finally settles every ctx of the branch.
    if (row.inflight) { hive.preMergeInFlight.clear(); hive.settleReviewedLanding(done); }
    assert.deepEqual(hive.cleared, row.after, 'the one logged landing');
    assert.equal(hive.suiteLandingCtx.size, 0);
  });
}

test('a red or rebase-failed suite is failed before any state is read', () => {
  const hive = fakeHive(() => true);
  hive.preMergeInFlight = new Set(['/r\0b1']);
  assert.equal(landing.suiteLandingOutcome(hive, 'w/b1', { ...evidence, result: { ok: false } }, null), 'failed');
  assert.equal(landing.suiteLandingOutcome(hive, 'w/b1', { ...evidence, rebaseFailure: 'conflict' }, null), 'failed');
});

test('the target moved during the review: the rebased head that landed is logged merged', () => {
  const REBASED = 'b'.repeat(40);
  const hive = fakeHive(() => false);
  hive.ffMergeDeps.git = (repo, args) => ({ status: args.includes(REBASED) ? 0 : 1, stdout: '', stderr: '' });
  hive.settleReviewedLanding(done, REBASED);
  assert.deepEqual(hive.cleared, ['merged']);
  assert.equal(hive.suiteLandingCtx.size, 0);
  // No landed head (declined, held or crashed review): the stale dry-run head is not on the target.
  const declined = fakeHive(() => false);
  declined.ffMergeDeps.git = hive.ffMergeDeps.git;
  declined.settleReviewedLanding(done, undefined);
  assert.deepEqual(declined.cleared, ['declined']);
});

test('close during review with blocking findings: the merged head is recorded as landed', async () => {
  const { runPreMergeReviewAndFinish } = loadTs('src/main/hiveAutoMerge.ts');
  const REBASED = 'c'.repeat(40);
  const initial = { repo: '/r', branch: 'b1', head: CAND, target: 'main', testLine: '', cardId: undefined };
  const key = `${initial.repo}\0${initial.branch}`;
  let successes = 0;
  const self = {
    mergeReviewer: { reviewBranch: async () => ({ ok: true, blocking: [{ text: 'bad' }], nonBlocking: [], findings: [] }) },
    campSuiteJobBoundMs: 60000, gateHeldMs: () => 0,
    readLedger: () => [],
    reviewerPassedAtTip: () => false,
    mergeReviewedAt: () => false,
    cancelMergeForSendBack: () => false,
    recordOwedFindings() {},
    holdPlayerText: () => false,
    liveSizeSkip: () => undefined,
    reviewWaitingOnMerge: () => false,
    preMergeCloseRequested: new Set([key]),
    ffMergeOffMain: async (s, m, t, closing, ev, dry) => (dry ? { ok: true, head: CAND } : { ok: true, head: REBASED }),
    recordAutoMergeSuccess() { successes++; },
    holdForBoss(a, b, c, why, body) { throw new Error('held: ' + why + ' ' + body); },
    send() {},
    appendLog() {},
  };
  const landed = {};
  await runPreMergeReviewAndFinish.call(self, 'w', 'god', {}, initial, [], [], false, undefined, { value: false }, landed);
  assert.equal(successes, 1);
  assert.equal(landed.head, REBASED);
});
