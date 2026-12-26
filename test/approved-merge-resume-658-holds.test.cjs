'use strict';

// Card 658, holds and owed rebases: the resume lands an approved merge, but not one the Boss holds, and a rebase stops
// being the worker's once the done for it arrives. The state table is docs/design/658-approved-merge-survives-restart.md.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, BRANCH, RED_TEST, TARGET, TIMER_NEVER_FIRES_MS, TOKENS_FIELD, commit, expireHeldRebase, floor, git, makeRepos } = require('../test-support/approved-merge-fixture.cjs');
const { tipOf, rows, reviewerOf, restart, startupSweeps, approvedAndWaiting } = require('../test-support/approved-merge-resume-fixture.cjs');

const resume = async (g) => { g.hive.resumeApprovedMerges(); await g.idle(); };
const clean = (repos) => reviewerOf({ [tipOf(repos)]: { state: 'clean' } });

/** Lime says good while a review card is open, and the reviewer then reports needs_boss for `reason`. */
async function heldByReviewer(t, repos, reason) {
  const f = await floor(t, repos);
  await f.hive.ensureAgent({ id: 'sprig', name: 'Sprig', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  const head = tipOf(repos);
  f.hive.writeTasks([...f.hive.tasks().tasks, {
    id: 'rv1', kind: 'review', title: 'Review c', status: 'doing', assignee: 'sprig', dependsOn: [], createdAt: '2026-11-12T00:00:00Z',
    reviewOf: { card: 'c', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head, round: 1 }
  }]);
  f.answer('good');
  await f.idle();
  assert.equal(rows(f, 'approved-merge-awaits-review').length, 1);
  const review = { card: 'c', head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'seen' }], tokens: TOKENS_FIELD, leftovers: [], needs_boss: { reason } };
  fs.writeFileSync(path.join(f.home, 'hive', 'agents', 'sprig', 'outbox', 'report.json'), JSON.stringify({ to: 'boss', act: 'done', subject: 'reviewed', body: 'reviewed', cardId: 'rv1', review }));
  await f.hive.routeSettled();
  return f;
}

// A reason Camp can route by itself is still the reviewer's hold once Lime has approved.
for (const reason of ['the Boss rules on the scope', 'this is a tests-only head', 'the branch needs a rebase']) {
  test(`needs_boss after Lime approved ("${reason}")... holds the merge through a resume and a restart`, async (t) => {
    const repos = makeRepos(t);
    const f = await heldByReviewer(t, repos, reason);
    const before = f.head();
    assert.equal(f.get().bossTriage?.reason, reason);
    f.hive.setMergeReviewer(clean(repos));
    await resume(f);
    const g = await restart(f, repos, clean(repos));
    await startupSweeps(g);
    await resume(g);
    assert.equal(g.head(), before);
    assert.ok(g.get().approveAction, 'the approval stays on the card');
    assert.equal(rows(g, 'approved-merge-resumed').length, 0);
  });
}

test('the Boss lifts the hold... and the approved merge lands', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await heldByReviewer(t, repos, 'the Boss rules on the scope');
  assert.equal(f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', triageResolved: true }).ok, true);
  f.hive.setMergeReviewer(clean(repos));
  await resume(f);
  assert.equal(f.head(), tip);
  assert.equal(f.get().status, 'done');
});

test('an infra-held retry... waits out a Boss hold too', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  const past = new Date(Date.now() - 60_000).toISOString();
  const infraHold = { cause: 'review-service', kind: 'review-wait', reason: 'review could not run', head: tipOf(repos), firstAt: past, lastAt: past, attempts: 1, nextAt: past };
  f.hive.patchTask('c', { approveAction: { ...f.get().approveAction, infraHold }, bossTriage: { at: new Date().toISOString(), reason: 'the Boss rules on the scope' } });
  const before = f.head();
  const g = await restart(f, repos, clean(repos));
  await g.hive.retryInfraHolds();
  await g.idle();
  assert.equal(g.head(), before);
  // The infra hold goes, so its cap cannot drop the approval while the Boss decides; the resume owns the merge.
  assert.ok(g.get().approveAction && g.get().limeApproval);
  assert.equal(g.get().approveAction.infraHold, undefined);
  g.hive.patchTask('c', { bossTriage: undefined });
  await resume(g);
  assert.equal(g.get().status, 'done');
});

// Older builds' startup migration wrote a triage on approved cards: bookkeeping, not a ruling.
for (const reason of ['lime-ask-note', undefined]) {
  test(`the migration's triage (${reason ?? 'no reason'})... does not hold an approved merge`, async (t) => {
    const repos = makeRepos(t);
    const tip = tipOf(repos);
    const f = await approvedAndWaiting(t, repos);
    f.hive.patchTask('c', { bossTriage: { at: new Date().toISOString(), ...(reason ? { reason } : {}) } });
    const g = await restart(f, repos, clean(repos));
    await startupSweeps(g);
    await resume(g);
    assert.equal(g.head(), tip);
    assert.equal(g.get().status, 'done');
  });
}

test('a restart after the rebase done... lands the rebased branch and arms no timeout for it', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: TIMER_NEVER_FIRES_MS });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  assert.ok(f.get().approveAction.pendingRebase, 'a rebase is owed');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  f.hive.setMergeReviewer(reviewerOf());
  await f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`);
  assert.equal(rows(f, 'approved-merge-review-wait').length, 1, 'the rebased head waits on its review');
  const mail = f.bossMail().length;
  expireHeldRebase(f);
  assert.ok(f.get().approveAction, 'the timeout of a rebase already done drops nothing');
  assert.equal(f.bossMail().length, mail);
  const tip = tipOf(repos);
  const g = await restart(f, repos, clean(repos));
  g.hive.resumeApprovedRebaseTimers();
  assert.equal(g.hive.rebaseTimers.size, 0);
  await startupSweeps(g);
  await resume(g);
  assert.equal(g.head(), tip);
  assert.equal(g.get().status, 'done');
});
