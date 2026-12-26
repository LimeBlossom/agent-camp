'use strict';

// Card 658, a Boss hold that arrives while Camp is already landing an approved merge: the in-process retry, the
// cherry-pick test run, the infra cap and the reviewer's accept all leave the branch off its target.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, BRANCH, PASS_TEST_FILE, RED_TEST, TARGET, TIMER_NEVER_FIRES_MS, commit, expireHeldRebase, floor, git, makeRepos, until } = require('../test-support/approved-merge-fixture.cjs');
const { tipOf, rows, reviewerOf, restart, acceptTip, approvedAndWaiting } = require('../test-support/approved-merge-resume-fixture.cjs');

/** A Boss hold dated after Lime's answer. */
const hold = (f) => f.hive.patchTask('c', { bossTriage: { at: new Date().toISOString(), reason: 'the Boss rules on the scope' } });
const lift = async (f) => { f.hive.patchTask('c', { bossTriage: undefined }); f.hive.resumeApprovedMerges(); await f.idle(); };

/** A reviewer whose one run stays open until `settle()`. */
function heldReviewer() {
  const status = {};
  const r = {
    reviewStatus: (_repo, head) => status[head] ?? { state: 'none' },
    reviewBranch: (o) => new Promise((res) => {
      r.settle = async () => {
        status[o.head] = { state: 'clean' };
        res({ ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' });
        await new Promise((next) => setImmediate(next));
      };
    })
  };
  return r;
}

function assertHeld(f, before) {
  assert.equal(f.head(), before, 'the Boss hold keeps the merge off the target');
  assert.notEqual(f.get().status, 'done');
  assert.ok(f.get().approveAction && f.get().limeApproval, 'the approval stays on the card');
}

function assertLanded(f) {
  assert.equal(f.get().status, 'done');
}

test('a Boss hold set while the merge review runs... stops the retry, and lifting it lands the merge', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const reviewer = heldReviewer();
  f.hive.setMergeReviewer(reviewer);
  const before = f.head();
  f.answer('good');
  await f.idle();
  hold(f);
  await reviewer.settle();
  await f.idle();
  assertHeld(f, before);
  await lift(f);
  assert.equal(f.head(), tipOf(repos));
  assertLanded(f);
});

test('a Boss hold set while the cherry-pick tests run... keeps the tested commits off the target', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', PASS_TEST_FILE);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'moved\n');
  const before = f.head();
  f.answer('good');
  assert.ok(f.hive.approvedRuns.size, 'the scoped tests are running');
  hold(f);
  await f.idle();
  assertHeld(f, before);
  await lift(f);
  assert.notEqual(f.head(), before);
  assertLanded(f);
});

test('a Boss hold longer than the infra cap... keeps the infra-held approval', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  git('-C', repos.repo, 'checkout', '-q', '-b', 'elsewhere');
  f.answer('good');
  await f.idle();
  assert.ok(f.get().approveAction.infraHold, 'the merge is infra-held');
  hold(f);
  await f.hive.retryInfraHolds(Date.now() + 30 * 24 * 3600e3);
  assert.ok(f.get().approveAction && f.get().limeApproval, 'the hold is not capped away');
  git('-C', repos.repo, 'checkout', '-q', TARGET);
  await lift(f);
  assert.equal(f.head(), tipOf(repos));
  assertLanded(f);
});

for (const held of [true, false]) test(`the reviewer accepts an approved card ${held ? 'the Boss holds... so the replay stays off the target' : 'with no hold... and the replay lands it'}`, async (t) => {
  const repos = makeRepos(t, { campSuite: true });
  const f = await approvedAndWaiting(t, repos, { card: { approvalRequired: true } });
  const before = f.head();
  const g = await restart(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  if (held) hold(g);
  await acceptTip(g, repos);
  await until(() => rows(g, 'review-accept-replayed').length && (held ? rows(g, 'auto-merge-cancelled-boss-triage').length || g.head() !== before : g.get().status === 'done'));
  await g.idle();
  if (!held) return assert.equal(g.head(), tipOf(repos));
  assertHeld(g, before);
  await lift(g);
  assert.equal(g.head(), tipOf(repos));
  assertLanded(g);
});

// Every outcome of an approved merge is settled in one place, so the hold is checked there for all of them.
const SETTLED_UNDER_HOLD = {
  'a red run (needs-rebase)': (repos) => ({ kind: 'needs-rebase', approvedHead: tipOf(repos), patchIds: [], why: 'the scoped tests are red' }),
  'an exception': () => ({ kind: 'exception', reason: 'the cherry-pick failed' }),
  'an infra exception': () => ({ kind: 'exception', reason: 'git lost a race', infra: 'git-race' }),
  'a boss-held stop': () => ({ kind: 'boss-held', reason: 'the Boss held the card while the scoped tests ran' })
};

/** An infra-held approved merge whose test run is in hand and Boss-held: `end` settles the run. */
async function heldRun(t, repos) {
  const now = new Date().toISOString();
  const infraHold = { cause: 'git-race', kind: 'exception', reason: 'earlier try', head: tipOf(repos), firstAt: now, lastAt: now, attempts: 1, nextAt: now };
  const f = await floor(t, repos, { action: { infraHold } });
  f.hive.patchTask('c', { humanQA: f.get().humanQA.map((e) => ({ ...e, a: 'good', answeredAt: now })) });
  f.hive.recordApprovalFromAnswer(f.get(), 'good', f.get().approveAction);
  let end;
  f.hive.holdApprovedRun(f.get(), f.get().approveAction, 'good', new Promise((res) => { end = res; }));
  hold(f);
  const held = [f.get().status, f.get().assignee];
  return { f, held, end: async (attempt) => { end(attempt); await f.idle(); } };
}

for (const [kind, attempt] of Object.entries(SETTLED_UNDER_HOLD)) test(`${kind} under a Boss hold... keeps the approval and asks nothing of anyone`, async (t) => {
  const repos = makeRepos(t);
  const { f, held, end } = await heldRun(t, repos);
  await end(attempt(repos));
  const card = f.get();
  assert.ok(card.approveAction && card.limeApproval, 'the approval stays on the card');
  assert.equal(card.approveAction.infraHold, undefined);
  assert.equal(card.approveAction.pendingRebase, undefined, 'no rebase is asked');
  assert.deepEqual([card.status, card.assignee], held, 'the card does not move');
  assert.deepEqual(f.hive.inbox('w1'), []);
  assert.equal(rows(f, 'approved-merge-exception').length, 0);
  assert.equal(rows(f, 'approved-merge-boss-held').length, 1);
});

test('commits that landed under a Boss hold... are settled as merged', async (t) => {
  const repos = makeRepos(t);
  const { f, end } = await heldRun(t, repos);
  git('-C', repos.repo, 'merge', '-q', '--ff-only', BRANCH);
  await end({ kind: 'merged', head: tipOf(repos), before: repos.base, mode: 'fast-forward' });
  assertLanded(f);
});

test('lifting a Boss hold set over a red run... retries the merge, and the red run then asks for the rebase', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: TIMER_NEVER_FIRES_MS });
  commit(repos.repo, 'other.txt', 'moved\n');
  const before = f.head();
  f.answer('good');
  hold(f);
  await f.idle();
  assertHeld(f, before);
  assert.equal(f.get().approveAction.pendingRebase, undefined, 'no rebase is asked under the hold');
  await lift(f);
  assert.ok(f.get().approveAction.pendingRebase, 'a rebase is owed');
  assert.equal(rows(f, 'approved-merge-rebase').length, 1);
});

test('a rebase timeout under a Boss hold... keeps the approval and waits again, so it still ends after the lift', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: TIMER_NEVER_FIRES_MS });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  hold(f);
  expireHeldRebase(f);
  assert.ok(f.get().approveAction?.pendingRebase && f.get().limeApproval, 'the approval and the owed rebase stay');
  assert.ok(f.hive.rebaseTimers.has('c'), 'the wait is armed again');
  f.hive.patchTask('c', { bossTriage: undefined });
  expireHeldRebase(f);
  assert.equal(f.get().approveAction, undefined, 'with no hold the timeout is the Boss\'s');
});
