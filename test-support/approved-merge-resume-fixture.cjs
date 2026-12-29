'use strict';

// Card 658: the restart helpers both approved-merge-resume-658 files share.

const path = require('node:path');
const assert = require('node:assert/strict');
const { BRANCH, HiveManager, TARGET, TOKENS_FIELD, floor, git } = require('./approved-merge-fixture.cjs');
const loadTs = require('./load-ts.cjs');
const { costMarker } = loadTs('src/main/askCost.ts');

const LOG_ROWS = 500;
const tipOf = (repos) => git('-C', repos.wt, 'rev-parse', 'HEAD');
const rows = (f, kind) => f.hive.logTail(LOG_ROWS).filter((e) => e.kind === kind);
const passedAt = (repos, head) => ({ repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head, step: 1 });

/** A reviewer with a fixed status per head, whose runs settle to `settles`, or never when it is unset. */
function reviewerOf(status = {}, { settles, writing } = {}) {
  const calls = [];
  return {
    calls,
    reviewStatus: (_repo, head) => status[head] ?? { state: 'none' },
    reviewBranch: (o) => {
      calls.push(o.head);
      if (!settles) return new Promise(() => {});
      status[o.head] = { state: settles };
      return Promise.resolve({ ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' });
    },
    ...(writing ? { writingCheck: () => ({ ok: true, blocking: writing.map((text) => ({ text })), nonBlocking: [], findings: [] }) } : {})
  };
}

/** Camp restarted: a fresh HiveManager over the same home, so nothing the first one held in memory is left. */
async function restart(f, repos, reviewer) {
  await f.hive.flushWrites();
  const hive = new HiveManager(() => f.home);
  hive.setFfMergeDeps({ repos: { GT: path.join(f.home, 'no-gt'), HoHo: path.join(f.home, 'no-hoho') } });
  hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => false });
  if (reviewer) hive.setMergeReviewer(reviewer);
  const idle = async () => { do { await hive.approvedRunsIdle(); await hive.flushWrites(); } while (hive.approvedRuns.size); };
  return { ...f, hive, idle, get: () => hive.tasks().tasks.find((x) => x.id === 'c'), bossMail: () => hive.inbox('god-1').filter((m) => m.from !== 'w1') };
}

/** The startup sweeps in mainServices order, ending with the resume. */
async function startupSweeps(f) {
  const migrated = f.hive.migrateBlockedCardsToWaitingOn().migrated;
  f.hive.sweepBossHolds();
  f.hive.autoUnblockDependents();
  f.hive.rerouteBareReviews();
  f.hive.sweepOpenAskCards();
  void f.hive.resumeReviewWaits();
  await f.hive.flushWrites();
  return migrated;
}

/** Lime approved, and the merge waits on a review that never settles in this process. */
async function approvedAndWaiting(t, repos, opts) {
  const f = await floor(t, repos, opts);
  f.hive.setMergeReviewer(reviewerOf());
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'nothing merged before the restart');
  assert.ok(f.get().limeApproval && f.get().approveAction, 'the approval is on the card');
  return f;
}

const HIGHER = { ...TOKENS_FIELD, net: 'higher' };

/** The reviewer's accept of the branch tip. The replayed done is routed to the end, so a caller reads whether it
 *  merged; `queued` leaves the replay unrouted. */
async function acceptTip(g, repos, tokens = TOKENS_FIELD, { queued = false } = {}) {
  const head = tipOf(repos);
  if (queued) g.hive.routeOnce = () => {};
  // The replayed done merges only for a project with a repo and a done that carries its test line.
  g.hive.setFfMergeDeps({ repos: { GT: path.join(g.home, 'no-gt'), HoHo: path.join(g.home, 'no-hoho'), Camp: repos.repo } });
  const done = { from: 'w1', subject: 'c done', body: 'tests: 5/5 pass' };
  g.hive.reviewAccept(g.get(), { id: 'rv1', kind: 'review', status: 'doing', review: { done }, reviewOf: { card: 'c', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head } },
    { card: 'c', head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'seen' }], tokens, leftovers: [] }, 'sprig');
  if (queued) { await g.hive.flushWrites(); return; }
  await g.hive.routeSettled();
  await g.idle();
}

/** Lime answered the router's own "send it to a reviewer?" ask, then Camp restarted before the reviewer finished. */
async function answeredReviewAsk(t, repos, a, card = {}) {
  const f = await floor(t, repos, { action: null, card: { humanQA: [], ...card } });
  // Camp no longer writes this ask (card camp-merge-approvals-through-boss). One an older build wrote and Lime answered
  // still stands, so it is seeded as that build stored it.
  const q = `**Card: send it to a reviewer?**\n\nWhy it needs you: the done needs your approval before merge.\n\nYes sends it to a reviewer (an accept merges through the gate). No: send it back to the worker.\n\n${costMarker(HIGHER)}`;
  f.hive.patchTask('c', { tokens: HIGHER, humanQA: [{ q, answers: ['Yes', 'No'], askedBy: 'harness', askedAt: new Date().toISOString() }] });
  // His yes opened the review, and its stamp is what tells the pool edit check that this released card is with the reviewer.
  const review = { by: 'sprig', requestedAt: new Date().toISOString(), stage: 'reviewer', round: 1, reviewCard: 'rv1', head: tipOf(repos) };
  f.hive.patchTask('c', { review, humanQA: f.get().humanQA.map((e) => ({ ...e, a, answeredAt: new Date().toISOString() })) });
  return restart(f, repos, reviewerOf());
}

module.exports = { HIGHER, LOG_ROWS, acceptTip, answeredReviewAsk, tipOf, rows, passedAt, reviewerOf, restart, startupSweeps, approvedAndWaiting };
