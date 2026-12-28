'use strict';

// From the log of 2026-12-21 (snip-20261202-171600, a WWR merge): the merge review answered in 34 s with one finding at
// 89c441013. The 30 min limit also covered the gate that ran after it, so the job was reported as a timed-out review,
// the reviewer card named the worker's tip 328b5349 with no findings, and the Boss was asked for a hand merge of a card
// the reviewer already had.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { floor, git, commit, ID, BRANCH, TARGET, REVIEWER } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const loadTs = require('../test-support/load-ts.cjs');

const autoMerge = loadTs('src/main/hiveAutoMerge.ts');
const { REVIEWER_HOLD_NOTE } = loadTs('src/main/mergeNote.ts');
const { deadlinePassed } = loadTs('src/main/jobDeadline.ts');

const REVIEW_LIMIT_MS = 30 * 60_000;
const HEAD = 'a'.repeat(40);
const REBASED = 'c'.repeat(40);
const FINDING = { id: `${HEAD.slice(0, 9)}#1`, text: 'feature.txt:1 loses the first line' };
const REVIEW = { ok: true, skipped: false, blocking: [], nonBlocking: [FINDING], findings: [FINDING] };
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/** One WWR merge-review job on the lane, on a mocked clock: the target moved past the first gate, so a second one runs. */
function lane(t, extra = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = { holds: [], opened: [], gates: 0, reviews: 0, rows: [], waitsOnReviewer: false };
  const gate = new Promise((r) => { f.gateGreen = () => r({ ok: true, line: 'wwr gate green' }); });
  const plan = { kind: 'GT', repo: '/r', branch: 'w1/b', target: 'master', base: 'new-base', candidate: HEAD };
  const self = {
    lastMergeFlowStarted: false,
    presetFfResult: { result: { kind: 'passed', ok: true, repo: '/r', branch: 'w1/b', head: HEAD, target: 'master' } },
    campSuiteJobBoundMs: REVIEW_LIMIT_MS,
    ledgerBatch: null, suiteLaneRuns: new Set(), gateDrainWait: undefined, gateHeldMs: () => 0,
    preMergeInFlight: new Set(), preMergeCloseRequested: new Set(),
    mergeReviewer: { reviewBranch: async () => { f.reviews++; return REVIEW; } },
    registry: () => ({ godId: 'god', agents: { w1: { name: 'w1' } } }),
    openLedgerBatch() {}, readLedger: () => [], wakeCardsForDone: () => [], writtenAtOf: () => 0,
    recordResolvedCampBranch() {}, settleReviewedLanding() {}, recordOwedFindings() {}, patchTask() {},
    ffDeps: () => ({ repos: { GT: '/r' } }),
    appendLog: (row) => { f.rows.push(row); },
    holdSuiteLaneFor: (_gt, run) => { f.run = run; },
    reviewerPassedAtTip: () => false, mergeReviewedAt: () => false, cancelMergeForSendBack: () => false,
    holdPlayerText: () => false, liveSizeSkip: () => undefined,
    reviewWaitingOnMerge: () => f.waitsOnReviewer,
    reviewInfoOf: () => ({ repo: '/r', branch: 'w1/b', head: HEAD, target: 'master' }),
    ffMergeOffMain: async () => ({ pendingSuite: f.gates ? { ...plan, candidate: REBASED } : plan }),
    prepareSuiteOffMain: async () => ({ ...plan, candidate: REBASED, rebasedFrom: HEAD }),
    resolveConflictAtGate: async (_plan, prepared) => prepared,
    withBatchGateRun: (_branch, run) => run(),
    runGtGate: () => { f.gates++; return gate; },
    holdForBoss: (_sender, _god, _initial, subject, reason) => { f.holds.push({ subject, reason }); },
    openReviewCard: (_id, info) => { f.opened.push(info); },
    ...extra,
  };
  self.runPreMergeReviewAndFinish = (...a) => autoMerge.runPreMergeReviewAndFinish.call(self, ...a);
  f.start = () => autoMerge.autoFfMergeOnDone.call(self, 'w1', { to: 'god', act: 'done', from: 'w1' }, undefined, false,
    { repo: '/r', base: 'old-base', candidate: HEAD, result: { ok: true, line: 'green' } });  f.end = () => f.rows.find((r) => r.kind === 'suite-finished');
  return f;
}

test('a gate that outlasts the review limit is not reported as a timed-out review, and the findings are used', async (t) => {
  const f = lane(t);
  f.start();
  await flush();
  assert.equal(f.reviews, 1, 'the review answered');
  assert.equal(f.gates, 1, 'the gate for the moved target runs');
  t.mock.timers.tick(REVIEW_LIMIT_MS);
  await flush();
  assert.deepEqual(f.holds, []);
  assert.equal(f.end(), undefined, 'the gate still runs under its own limit');
  f.waitsOnReviewer = true;
  f.gateGreen();
  await f.run;
  assert.equal(f.end().outcome, 'finished');
  assert.deepEqual(f.holds, []);
  assert.deepEqual(f.opened.map((o) => o.findings), [[FINDING]]);
});

test('a finished review bound for the reviewer ends its lane job at once: no second gate runs first', async (t) => {
  const f = lane(t);
  f.waitsOnReviewer = true;
  f.start();
  await flush();
  assert.equal(f.end()?.outcome, 'finished');
  assert.equal(f.gates, 0);
  assert.deepEqual(f.opened.map((o) => o.findings), [[FINDING]]);
});

test('a merge step that hangs after the review is named as that step, not as the review', async (t) => {
  const f = lane(t, { ffMergeOffMain: () => new Promise(() => {}) });
  f.start();
  await flush();
  t.mock.timers.tick(REVIEW_LIMIT_MS);
  await f.run;
  assert.equal(f.end().outcome, 'merge-step-timeout');
  assert.equal(f.holds.length, 1);
  assert.equal(f.holds[0].subject, 'merge after its finished review timed out; not merged');
  assert.match(f.holds[0].reason, /^Merge check timed out after 30 min/);
});

test('a review that never answers is still reported as a timed-out review', async (t) => {
  const f = lane(t, { mergeReviewer: { reviewBranch: () => new Promise(() => {}) } });
  f.start();
  await flush();
  t.mock.timers.tick(REVIEW_LIMIT_MS);
  await f.run;
  assert.equal(f.end().outcome, 'timeout');
  assert.equal(f.holds[0].subject, 'merge review timed out; not merged');
});

/** The worker's tip rebased onto a target that moved, in its own folder, as the gate does it. */
function gateRebase(f) {
  commit(f.repo, 'other.txt', 'someone else landed\n');
  const dir = path.join(f.tmp, 'gate');
  git('-C', f.repo, 'worktree', 'add', '-q', '--detach', dir, BRANCH);
  git('-C', dir, 'rebase', '-q', TARGET);
  return git('-C', dir, 'rev-parse', 'HEAD');
}
const hold = (f) => f.hive.holdForBoss('w1', 'god-1', { branch: BRANCH, cardId: ID, target: TARGET }, 'not merged after review', 'the gate failed');

test('a finding on the gate\'s rebase is on the reviewer card, and the Boss is told the reviewer has it', async (t) => {
  const f = await floor(t);
  const rebased = gateRebase(f);
  assert.notEqual(rebased, f.head());
  const finding = { id: `${rebased.slice(0, 9)}#1`, text: 'feature.txt:1 loses the first line' };
  f.hive.recordOwedFindings(ID, [finding]);
  hold(f);
  const rc = f.openReview();
  assert.equal(rc.reviewOf.head, f.head(), 'the card names the worker\'s tip');
  assert.deepEqual(rc.reviewOf.findings, [finding]);
  assert.ok(rc.description.includes(finding.text));

  await f.settled(() => f.bossMail().length > 0);
  assert.equal(f.bossMail().length, 1);
  assert.match(f.bossMail()[0].body, /The reviewer has it now; nothing is needed from you\./);
  assert.doesNotMatch(f.bossMail()[0].body + f.card().notes, /hand merge/i);
  assert.ok(f.card().notes.includes(`${REVIEWER_HOLD_NOTE} (the gate failed)`));

  f.hive.markCardMerged(ID, f.head(), TARGET);
  assert.ok(f.card().notes.includes(`merged ${f.head().slice(0, 8)} into ${TARGET} (the gate failed)`), 'the note does not outlive the merge');
});

test('a finding on earlier work is not carried to a head with new commits', async (t) => {
  const f = await floor(t);
  f.hive.recordOwedFindings(ID, [{ id: `${f.head().slice(0, 9)}#1`, text: 'feature.txt:1 loses the first line' }]);
  commit(f.wt, 'feature.txt', 'first line\nfeature\n');
  hold(f);
  assert.deepEqual(f.openReview().reviewOf.findings, []);
});

test('a hold on a head already sent back asks the Boss for nothing', async (t) => {
  const f = await floor(t, { card: { status: 'todo' } });
  const at = '2026-12-23T08:24:07.000Z';
  f.hive.patchTask(ID, { sendBacks: 1, sentBackHead: { head: f.head(), at, by: REVIEWER }, review: { by: REVIEWER, requestedAt: at, stage: 'merge-review', head: f.head() } });
  hold(f);
  await f.settled(() => f.bossMail().length > 0);
  assert.equal(f.openReview(), undefined);
  assert.doesNotMatch(f.bossMail().map((m) => m.body).join('\n') + f.card().notes, /hand merge/i);
});

// Send-back on 70da0dbc: the catch around the second gate turned a step's timeout into a rebase failure, which ran a
// second model review and tried the merge while the timed-out step was still going.
const never = () => new Promise(() => {});
const HUNG = [
  ['Merge preparation', { prepareSuiteOffMain: never }],
  ['Conflict fix', { resolveConflictAtGate: never }],
  ['WWR gate', { runGtGate: () => Promise.reject(deadlinePassed(REVIEW_LIMIT_MS, 'WWR gate')) }],
];
for (const [step, stubs] of HUNG) {
  test(`a ${step} timeout holds the card as that step: no second review, no merge`, async (t) => {
    const f = lane(t, stubs);
    f.start();
    await flush();
    t.mock.timers.tick(REVIEW_LIMIT_MS);
    await flush();
    assert.equal(f.end()?.outcome, 'merge-step-timeout');
    assert.equal(f.reviews, 1);
    assert.equal(f.holds.length, 1);
    assert.equal(f.holds[0].subject, 'merge after its finished review timed out; not merged');
    assert.match(f.holds[0].reason, new RegExp(`^${step} timed out after 30 min`));
  });
}
