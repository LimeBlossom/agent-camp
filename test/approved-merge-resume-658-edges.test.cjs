'use strict';

// Card 658, what ends or does not end a recorded approval: unaccepted commits, a send-back, a shelved or reassigned card,
// a second pass over a merge in flight, and a resume that stops. The state table is
// docs/design/658-approved-merge-survives-restart.md.

const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { test, BRANCH, Q, TARGET, commit, floor, git, makeRepos } = require('../test-support/approved-merge-fixture.cjs');
const { HIGHER, acceptTip, answeredReviewAsk, tipOf, rows, passedAt, reviewerOf, restart, startupSweeps, approvedAndWaiting } = require('../test-support/approved-merge-resume-fixture.cjs');
const { attemptApprovedMerge, patchIds } = loadTs('src/main/approvedMerge.ts');

const resume = async (g) => { g.hive.resumeApprovedMerges(); await g.idle(); };
const restartAndResume = async (g, repos, reviewer) => {
  const next = await restart(g, repos, reviewer);
  await startupSweeps(next);
  await resume(next);
  return next;
};
/** What a further pass could repeat: mail to either side, and another attempt at the merge. */
const footprint = (g) => ({ boss: g.bossMail().length, worker: g.hive.inbox('w1').length, resumed: rows(g, 'approved-merge-resumed').length });
const rework = (f) => {
  const out = f.hive.applyRework('god-1', { id: 'r', from: 'god-1', to: 'w1', act: 'request', subject: 'redo', body: 'wrong approach', rework: 'c', escalate: false, timestamp: new Date().toISOString() });
  assert.ok(out.ok, out.reason);
};

// ---- Approve: an accept covers only what the reviewer saw ----

/** The reviewer accepted the tip, then `change` moved the branch, and Lime approved the new tip. */
async function approvedPastAccept(t, change) {
  const repos = makeRepos(t);
  const accepted = tipOf(repos);
  change(repos);
  const tip = tipOf(repos);
  const f = await floor(t, repos, { card: { reviewPassed: passedAt(repos, accepted) } });
  const reviewer = reviewerOf();
  f.hive.setMergeReviewer(reviewer);
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'not merged on the accept');
  assert.deepEqual(reviewer.calls, [tip], 'the merge review runs');
  assert.equal(rows(f, 'auto-merge-review-skipped').length, 0);
}

test('a commit added after the accept still gets a merge review', (t) => approvedPastAccept(t, (repos) => commit(repos.wt, 'src/later.txt', 'not seen\n')));

test('a rebase that changes the patches after the accept... still gets a merge review', (t) => approvedPastAccept(t, (repos) => {
  commit(repos.wt, 'src/feature.txt', 'feature work, changed\n');
  git('-C', repos.wt, 'reset', '-q', '--soft', 'HEAD~2');
  git('-C', repos.wt, 'commit', '-qm', 'src/feature.txt');
}));

/** A merge of the moved target into the branch that carries a file of its own. */
function mergeTargetIn(repos) {
  commit(repos.repo, 'moved.txt', 'target moved\n');
  git('-C', repos.wt, 'merge', '-q', '--no-commit', TARGET);
  commit(repos.wt, 'src/in-the-merge.txt', 'not seen\n');
}

test('a merge commit added after the accept still gets a merge review', (t) => approvedPastAccept(t, mergeTargetIn));

test('a rebase answered with a merge commit does not stand on the earlier review', (t) => {
  const repos = makeRepos(t);
  const asked = tipOf(repos);
  const approved = patchIds(repos.repo, `${TARGET}..${asked}`);
  mergeTargetIn(repos);
  const action = { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: asked, q: Q };
  const before = git('-C', repos.repo, 'rev-parse', TARGET);
  const attempt = attemptApprovedMerge(action, approved, (head) => ({ state: head === asked ? 'clean' : 'none' }));
  assert.equal(attempt.kind, 'review-wait');
  assert.equal(git('-C', repos.repo, 'rev-parse', TARGET), before);
});

// ---- What ends an approval ----

test('a send-back after the approval ends it... the restart does not land the rejected head', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  rework(f);
  assert.equal(f.get().approveAction, undefined);
  const before = f.head();
  const g = await restartAndResume(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  assert.equal(g.head(), before);
  assert.equal(footprint(g).resumed, 0);
});

test('a send-back after a yes to "an accept merges"... keeps the old head from landing', async (t) => {
  const repos = makeRepos(t);
  const f = await answeredReviewAsk(t, repos, 'Yes');
  rework(f);
  const before = f.head();
  const g = await restart(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  await acceptTip(g, repos, HIGHER);
  await resume(g);
  assert.equal(g.head(), before);
  assert.equal(rows(g, 'review-accept-replayed').length, 0);
});

test('a closed or shelved card is not landed', async (t) => {
  for (const over of [{ status: 'done' }, { backloggedAt: '2026-11-12T03:00:00Z' }]) {
    const repos = makeRepos(t);
    const f = await approvedAndWaiting(t, repos);
    f.hive.patchTask('c', over);
    const before = f.head();
    const g = await restartAndResume(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
    assert.equal(g.head(), before, JSON.stringify(over));
  }
});

test('reopening a closed approved card ends the approval... the cancelled merge does not land', async (t) => {
  for (const status of ['todo', 'blocked']) {
    const repos = makeRepos(t);
    const f = await approvedAndWaiting(t, repos);
    // Lime's kanban: a plain ledger patch, past the Boss's send-back rules.
    assert.ok(f.hive.patchTask('c', { status: 'done' }, { actor: 'lime' }));
    assert.ok(f.hive.patchTask('c', { status }, { actor: 'lime' }));
    assert.equal(f.get().approveAction, undefined, status);
    const before = f.head();
    const g = await restartAndResume(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
    assert.equal(g.head(), before, status);
    assert.equal(footprint(g).resumed, 0, status);
  }
});

test('a reassignment ends the approval... the branch stays with the previous worker', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  f.hive.patchTask('c', { assignee: 'w2' });
  const before = f.head();
  const g = await restartAndResume(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  assert.equal(g.head(), before);
  assert.equal(footprint(g).resumed, 0);
  assert.equal(rows(g, 'approved-merge-exception').length, 0);
});

// ---- One merge at a time ----

test('a resume pass over a merge already waiting... in this process does nothing', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await floor(t, repos);
  const reviewer = reviewerOf();
  f.hive.setMergeReviewer(reviewer);
  f.answer('good');
  await f.idle();
  const before = footprint(f);
  await resume(f);
  await resume(f);
  assert.deepEqual(reviewer.calls, [tip]);
  assert.equal(rows(f, 'approved-merge-review-wait').length, 1);
  assert.deepEqual(footprint(f), before);
});

test('a resume pass leaves a card whose accept is being replayed... to that replay', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos, { card: { approvalRequired: true } });
  const g = await restart(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  await startupSweeps(g);
  await acceptTip(g, repos, undefined, { queued: true });
  await resume(g);
  assert.equal(rows(g, 'approved-merge-resumed').length, 0);
});

// ---- A resume that stops is not repeated ----

test('a resume that hits a conflict asks for one rebase... over later passes and another restart', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  commit(repos.repo, 'src/feature.txt', 'the target wrote this first\n');
  const clean = { [tipOf(repos)]: { state: 'clean' } };
  const g = await restartAndResume(f, repos, reviewerOf(clean));
  assert.ok(g.get().approveAction?.pendingRebase, 'the worker owes a rebase');
  const after = footprint(g);
  await resume(g);
  assert.deepEqual(footprint(g), after);
  const h = await restartAndResume(g, repos, reviewerOf(clean));
  assert.deepEqual(footprint(h), after);
});

test('a resume with a blocking verdict sends the card back once... and ends the approval', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  const blocking = { [tipOf(repos)]: { state: 'blocking', blocking: ['data loss'] } };
  const before = f.head();
  const g = await restartAndResume(f, repos, reviewerOf(blocking));
  assert.equal(g.head(), before);
  assert.equal(g.get().approveAction, undefined);
  const after = footprint(g);
  await resume(g);
  const h = await restartAndResume(g, repos, reviewerOf(blocking));
  assert.deepEqual(footprint(h), after);
  assert.equal(rows(h, 'approved-merge-review-blocked').length, 1);
});

// ---- An infrastructure hold on a resumed merge ----

test('a red preflight that recovers is landed by the infra scan... with no new ask and no requeue', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await approvedAndWaiting(t, repos);
  git('-C', repos.repo, 'checkout', '-q', '-b', 'side');
  const g = await restartAndResume(f, repos, reviewerOf({ [tip]: { state: 'clean' } }));
  const hold = g.get().approveAction?.infraHold;
  assert.ok(hold, 'held');
  const asks = g.get().humanQA.length;
  git('-C', repos.repo, 'checkout', '-q', TARGET);
  await resume(g);
  assert.notEqual(g.head(), tip, 'a held merge is the infra scan\'s, not the resume\'s');
  await g.hive.retryInfraHolds(Date.parse(hold.nextAt) + 1);
  await g.idle();
  assert.equal(g.head(), tip);
  assert.equal(g.get().status, 'done');
  assert.equal(g.get().humanQA.length, asks);
  assert.equal(rows(g, 'review-wait-routed').length, 0);
});
