'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const {
  rejectPush,
  stageCampSuite,
  classifyApproveAnswer,
  APPROVE_ALLOWLIST,
  approvedTestFiles,
  limeApprovalFor,
  limeApprovalCovers,
  approvalNewCommitsNote,
  runApprovedTests,
  pruneApprovedScratch,
  killTestRun,
  isCardBlocked,
  askLime,
  planTaskMessage,
  HiveManager,
  TARGET,
  BRANCH,
  Q,
  TOKENS_FIELD,
  TOKEN_REVIEW,
  PASS_TEST_FILE,
  RED_TEST,
  TIP,
  sleep,
  until,
  TIMER_NEVER_FIRES_MS,
  expireHeldRebase,
  git,
  cherryPickLater,
  put,
  commit,
  makeRepos,
  floor
} = require('../test-support/approved-merge-fixture.cjs');

test('target moved, the picked commits touch no test and the repo has none: the harness lands them without a rebase request', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const moved = f.head();

  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  await f.idle();
  assert.notEqual(f.head(), moved, 'the approved commit was cherry-picked onto the moved target');
  assert.equal(git('-C', repos.repo, 'show', 'HEAD:src/feature.txt'), 'feature work');
  assert.equal(f.get().status, 'done');
  assert.equal(f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'no rebase request when there is no test file to run');
  assert.equal(f.bossMail().length, 1, 'the Boss hears the landed merge');
});

test('the scoped run covers the test files the approved commits touch', (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', PASS_TEST_FILE);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  // The run only sees the file once the pick has put it on the target, as the merge path does.
  cherryPickLater(repos.repo, tip);
  assert.deepEqual(approvedTestFiles(repos.repo, repos.base, tip), ['test/feature.test.cjs']);
});

test('the scoped run falls back to every test file when the approved commits touch none', (t) => {
  const repos = makeRepos(t);
  commit(repos.repo, 'test/x.test.cjs', PASS_TEST_FILE);
  commit(repos.repo, 'test/y.test.cjs', PASS_TEST_FILE);
  const base = git('-C', repos.repo, 'merge-base', TARGET, BRANCH);
  const tip = git('-C', repos.repo, 'rev-parse', BRANCH);
  assert.deepEqual(approvedTestFiles(repos.repo, base, tip), ['test/x.test.cjs', 'test/y.test.cjs']);
});

test('cleanup on: a cherry-picked branch whose worktree is clean is removed by patch id; the branch ref is kept', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', PASS_TEST_FILE);
  const f = await floor(t, repos, { cleanup: true });
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.equal(fs.existsSync(repos.wt), false, 'the picked worktree was removed');
  assert.equal(git('-C', repos.repo, 'rev-parse', '--verify', '-q', 'refs/heads/' + BRANCH).length > 0, true, 'the branch ref is kept');
  assert.match(f.hive.inbox('w1').find((m) => /MERGED/.test(m.subject)).body, /removed your worktree/);
});

// ── The approve path waits for the merge review of the head it lands ──────────
function fakeReviewer(status) {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    calls, status, release,
    reviewStatus: (_repo, head) => status[head] || { state: 'none' },
    reviewBranch: async (o) => { calls.push(o.head); await gate; return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
  };
}
const mailText = (f) => JSON.stringify(f.bossMail().map((m) => [m.subject, m.body]));

test('approved with the merge review pending: nothing merges, the Boss hears, and the merge lands when the review does', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'pending' } });
  f.hive.setMergeReviewer(rv);
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'no merge while the review is pending');
  assert.equal(f.get().status, 'blocked');
  assert.match(mailText(f), new RegExp('waiting on merge review of ' + tip.slice(0, 8)));
  f.answer('good');
  assert.equal(f.bossMail().length, 1, 'a second good does not mail the Boss again');
  rv.status[tip] = { state: 'clean' };
  rv.release();
  await until(() => f.get().status === 'done', 'the held merge landed');
  await f.idle();
  assert.equal(f.head(), tip, 'the held merge lands once the review is clean');
  assert.equal(f.get().status, 'done');
  assert.equal(rv.calls.length, 1, 'one review run, not one per good');
});

test('approved with unresolved blocking findings: nothing merges and the worker is reworked', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'blocking', blocking: ['null deref in feature.txt'] } });
  f.hive.setMergeReviewer(rv);
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'blocking findings keep the head out of the target');
  assert.notEqual(f.get().status, 'done');
  assert.equal(f.get().approveAction, undefined, 'the spent approval is dropped; the rework earns a fresh ask');
  // Card 2478: the findings go back on the card, not in mail.
  assert.equal(f.get().status, 'todo');
  assert.match(String(f.get().notes), /null deref in feature.txt/, 'the card carries the findings');
  assert.equal(rv.calls.length, 0, 'no new review is started for a head that already has one');
});

test('blocking findings record limeApproval.findingFixFrom as the reviewed head, keeping the approval', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'blocking', blocking: ['null deref in feature.txt'] } }));
  f.answer('good');
  await f.idle();
  const approval = f.get().limeApproval;
  assert.ok(approval, 'the send-back keeps the recorded approval');
  assert.equal(approval.findingFixFrom, tip, 'findingFixFrom is the head the review blocked');
});

test('approved with a clean merge review: the head merges', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'clean' } });
  f.hive.setMergeReviewer(rv);
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(f.get().status, 'done');
  assert.equal(rv.calls.length, 0);
});

test('a rebased head with the same patch ids reuses the pinned head clean review, and a blocked pinned review blocks it too', async (t) => {
  for (const pinned of [{ state: 'clean' }, { state: 'blocking', blocking: ['pinned finding'] }]) {
    const repos = makeRepos(t);
    commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
    const f = await floor(t, repos);
    const pinnedHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
    const rv = fakeReviewer({ [pinnedHead]: { state: 'clean' } });
    f.hive.setMergeReviewer(rv);
    commit(repos.repo, 'other.txt', 'target moved\n');
    f.answer('good');
    await f.idle();
    assert.ok(f.get().approveAction.pendingRebase, 'held for a rebase');
    git('-C', repos.wt, 'rebase', '-q', TARGET);
    const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');
    assert.notEqual(rebased, pinnedHead);
    rv.status[pinnedHead] = pinned;
    const before = f.head();
    await f.workerDone('c rebased: branch ' + BRANCH + '. tests: 5/5 pass');
    await f.idle();
    if (pinned.state === 'clean') {
      assert.equal(f.head(), rebased, 'same patch ids, clean pinned review: merges');
      assert.equal(rv.calls.length, 0, 'no second review');
    } else {
      assert.equal(f.head(), before, 'pinned review has blocking findings: no merge');
      assert.notEqual(f.get().status, 'done');
    }
  }
});

// ── Card 2174: merge review follow-ups ──

test('a review that lands is no longer pending by the time the caller of reviewBranch resumes', async () => {
  const loadTs = require('../test-support/load-ts.cjs');
  const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
  let stored = {};
  const r = new MergeReviewer({
    repos: () => ['/repo'], enabled: () => true, now: () => 1,
    git: (_cwd, args) => (args.includes('--name-only') ? 'a.ts\0' : 'diff'),
    runReview: async () => ({ ok: true, stdout: 'REVIEW_BEGIN\nNo defects found.\n```json\n{"findings":[]}\n```\nREVIEW_END\n' }),
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); }
  });
  const seen = [];
  await r.reviewBranch({ repo: '/repo', branch: 'b', head: 'h1', base: 'base' }).then(() => seen.push(r.reviewStatus('/repo', 'h1').state));
  assert.deepEqual(seen, ['clean'], 'the first retry sees the landed review, not pending');
});

test('Lime-approved merge with a review that cannot run: held with a plain mail, retried, and lands once an engine runs it', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const status = { [tip]: { state: 'infra', reason: 'credit exhausted' } };
  const calls = [];
  // The reviewer parks on a gate after recording its call, so the retry entry is deterministically still running when the call count is observed.
  let release;
  const gate = new Promise((r) => { release = r; });
  f.hive.setMergeReviewer({
    reviewStatus: (_r, head) => status[head] || { state: 'none' },
    reviewBranch: async (o) => { calls.push(o.head); if (calls.length === 1) await gate; return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
  });
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'held, not merged');
  assert.notEqual(f.get().status, 'done');
  assert.ok(f.get().approveAction, 'the approval is kept');
  assert.match(mailText(f), /review could not run: credit exhausted/);
  assert.doesNotMatch(mailText(f), /review of .* failed/);
  f.hive.retryUnrunnableReviews();
  assert.equal(calls.length, 0, 'not before the retry interval');
  f.hive.retryUnrunnableReviews(Date.now() + 6 * 60 * 1000);
  await until(() => calls.length === 1, 'the first retry ran the review');
  assert.equal(f.hive.unrunnableReviews.get(f.get().id)?.running, true, 'the call count is visible while the entry is still running');
  f.hive.retryUnrunnableReviews(Date.now() + 20 * 60 * 1000);
  assert.equal(calls.length, 1, 'a retry fired while the entry runs is skipped');
  release();
  // The retry marks its entry running synchronously and re-holds with a fresh, idle entry once its review settles: wait for that, not for the reviewer call (a retry fired while the entry is still running is skipped, so the second retry would never merge).
  await until(() => f.hive.unrunnableReviews.get(f.get().id)?.running === false, 'the first retry settled and re-held');
  await f.idle();
  assert.equal(f.bossMail().length, 1, 'still held (engine still down): no second mail');
  status[tip] = { state: 'clean' };
  f.hive.retryUnrunnableReviews(Date.now() + 20 * 60 * 1000);
  await until(() => f.get().status === 'done', 'the second retry merged');
  await f.idle();
  assert.deepEqual(calls, [tip, tip]);
  assert.equal(f.head(), tip, 'merged once the review could run');
  assert.equal(f.get().status, 'done');
});

test('a review that settles with no record holds the approval as a review-service failure: one review, no exception, no inline re-hold (card 5370)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  const before = f.head();
  f.answer('good');
  await f.idle();
  rv.release();
  await until(() => f.get().approveAction?.infraHold?.cause === 'review-service', 'the review-service hold was set');
  await f.idle();
  assert.equal(rv.calls.length, 1, 'no second review for a head whose review left no record');
  assert.equal(f.head(), before, 'nothing merges');
  assert.equal(f.bossMail().length, 1, 'the waiting mail only');
  assert.match(mailText(f), /merge review/i);
  assert.equal(f.get().approveAction?.infraHold?.cause, 'review-service', 'the approval is kept for the scan to retry');
  assert.equal(rv.calls[0], tip);
});

test('a rebased head whose patch ids differ from the pinned head does not reuse the pinned review', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos);
  const pinnedHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [pinnedHead]: { state: 'clean' } });
  f.hive.setMergeReviewer(rv);
  commit(repos.repo, 'other.txt', 'target moved\n');
  f.answer('good');
  await f.idle();
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  commit(repos.wt, 'extra.txt', 'changed during the rebase\n');
  const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const before = f.head();
  await f.workerDone('c rebased: branch ' + BRANCH + '. tests: 5/5 pass');
  await f.idle();
  assert.equal(f.head(), before, 'different patch ids: the pinned review does not cover the new tip');
  assert.deepEqual(rv.calls, [rebased], 'the new tip gets its own review');
});

// ── Card 2157: Lime's approval outlives a dropped held merge and covers a rebased head ──

test('Lime approving a merge ask records limeApproval {head, patchIds, answeredAt} on the card', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  const approval = f.get().limeApproval;
  assert.equal(approval.head, git('-C', repos.wt, 'rev-parse', 'HEAD'));
  assert.equal(approval.patchIds.length, 2, 'one patch id per approved commit');
  assert.ok(Date.parse(approval.answeredAt) > 0);
});

test('Lime approving a legacy hold (approvalRequired, no approvalHeldAt) stamps the hold at her answer, so it is hers to lift', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { card: { approvalRequired: true } });
  assert.equal(f.get().approvalHeldAt, undefined, 'a legacy hold carries no stamp');
  f.answer('good');
  await f.idle();
  const card = f.get();
  assert.equal(card.approvalHeldAt, card.limeApproval.answeredAt, 'the legacy hold is stamped at the answer time');
});

test('limeApprovalCovers: a hold with no approvalHeldAt is not lifted, a stamp at or before the answer is', (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const approval = limeApprovalFor({ repo: repos.repo, target: TARGET, head }, '2026-12-07T00:24:08Z');
  const rev = `refs/heads/${BRANCH}`;
  assert.equal(limeApprovalCovers({ approvalRequired: true, limeApproval: approval }, repos.repo, TARGET, rev), false);
  assert.equal(limeApprovalCovers({ approvalRequired: true, approvalHeldAt: '2026-12-07T00:24:08Z', limeApproval: approval }, repos.repo, TARGET, rev), true);
});

test('limeApprovalCovers: a recorded branch must match the merged branch; old approvals without one still cover', (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const at = '2026-12-07T00:24:08Z';
  const card = (limeApproval) => ({ approvalRequired: true, approvalHeldAt: at, limeApproval });
  const rev = `refs/heads/${BRANCH}`;
  const withBranch = limeApprovalFor({ repo: repos.repo, target: TARGET, head, branch: BRANCH }, at);
  assert.equal(withBranch.branch, BRANCH);
  assert.equal(limeApprovalCovers(card(withBranch), repos.repo, TARGET, rev, BRANCH), true);
  assert.equal(limeApprovalCovers(card(withBranch), repos.repo, TARGET, rev, 'other-branch'), false);
  const old = limeApprovalFor({ repo: repos.repo, target: TARGET, head }, at);
  assert.equal(limeApprovalCovers(card(old), repos.repo, TARGET, rev, 'other-branch'), true);
});

test('limeApprovalCovers: a same-patch head on another branch is not covered, the same branch and a legacy approval are', (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const stamp = '2026-12-07T00:24:08Z';
  const card = (approval) => ({ approvalRequired: true, approvalHeldAt: stamp, limeApproval: approval });
  const approval = limeApprovalFor({ repo: repos.repo, target: TARGET, head, branch: BRANCH }, stamp);
  assert.equal(approval.branch, BRANCH);
  git('-C', repos.wt, 'branch', 'other-branch');
  git('-C', repos.wt, 'checkout', '-q', 'other-branch');
  git('-C', repos.wt, 'commit', '-q', '--amend', '-m', 'reworded, same patch');
  const rev = 'refs/heads/other-branch';
  assert.notEqual(git('-C', repos.wt, 'rev-parse', 'HEAD'), head);
  assert.equal(limeApprovalCovers(card(approval), repos.repo, TARGET, rev), true, 'no branch given: patch ids cover it');
  assert.equal(limeApprovalCovers(card(approval), repos.repo, TARGET, rev, 'other-branch'), false);
  const { branch, ...legacy } = approval;
  assert.equal(limeApprovalCovers(card(legacy), repos.repo, TARGET, rev, 'other-branch'), true, 'a legacy approval records no branch');
  assert.equal(limeApprovalCovers(card(approval), repos.repo, TARGET, `refs/heads/${BRANCH}`, `refs/heads/${BRANCH}`), true);
});

test('dropping the held merge on the rebase timeout keeps the recorded approval', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: TIMER_NEVER_FIRES_MS });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  const recorded = f.get().limeApproval;
  assert.ok(recorded, 'recorded when Lime answered');
  expireHeldRebase(f);
  assert.equal(f.get().approveAction, undefined, 'the held merge is dropped');
  assert.deepEqual(f.get().limeApproval, recorded, 'the approval is not');
});

test('a worker done on a held merge whose card the rebase work moved to doing still retries the merge', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  f.hive.writeTasks([{ ...f.get(), status: 'doing' }]);
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');
  await f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`);
  assert.equal(f.head(), rebased);
  assert.equal(f.get().status, 'done');
});

test('one answer mails the Boss once, however many steps the held merge goes through (review wait, then a send-back)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  f.answer('good');
  assert.equal(f.bossMail().length, 1, 'the review wait mails the Boss');
  rv.status[tip] = { state: 'blocking', blocking: ['null deref in feature.txt'] };
  rv.release();
  await until(() => f.get().status === 'todo', 'the card went back to the worker');
  await f.idle();
  assert.equal(f.get().status, 'todo', 'the card went back to the worker');
  assert.equal(f.bossMail().length, 1, 'the send-back does not mail the same answer again');
});

test('one answer mails the Boss once: review wait, then a conflicting target asks the worker to rebase', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  f.answer('good');
  assert.equal(f.bossMail().length, 1);
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  rv.status[tip] = { state: 'clean' };
  rv.release();
  await until(() => f.get().approveAction?.pendingRebase, 'the rebase was requested');
  await f.idle();
  assert.ok(f.get().approveAction.pendingRebase, 'the rebase was requested');
  assert.equal(f.bossMail().length, 1, 'the rebase request does not mail the same answer again');
});


// ── Merge review states that are neither clean nor blocking ──────────────────

test('approved with a failed merge review: nothing merges, the approval is held as a review-service failure, no mail, no re-run (card 5370)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'failed' } });
  f.hive.setMergeReviewer(rv);
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'a failed review keeps the head out of the target');
  assert.notEqual(f.get().status, 'done');
  assert.equal(f.bossMail().length, 0, 'no exception mail, no waiting mail');
  assert.equal(f.get().approveAction?.infraHold?.cause, 'review-service');
  assert.match(f.get().approveAction.infraHold.reason, /merge review of .* failed/);
  assert.equal(rv.calls.length, 0, 'a failed review is not started again inline');
});

for (const rerun of ['clean', 'failed']) {
  test(`yes on an ask released after two failed reviews: the retry scan reruns the review (${rerun})`, async (t) => {
    const repos = makeRepos(t);
    const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
    const action = { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: tip, q: Q, tokensAtAsk: TOKENS_FIELD };
    const heldAsk = { entry: { q: Q, askedAt: '2026-11-12T00:00:00Z' }, action, since: '2026-11-12T00:00:00Z', failedHead: tip };
    const f = await floor(t, repos, { action: null, card: { humanQA: [], heldAsk } });
    const calls = [];
    let state = 'failed';
    f.hive.setMergeReviewer({
      reviewStatus: () => ({ state }),
      reviewBranch: async (o) => { calls.push(o.head); state = rerun; return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
    });
    await f.hive.driveHeldAsk('c');
    assert.equal(f.get().approveAction?.head, tip, 'the ask reached Lime');
    const before = f.head();
    f.answer('good');
    await f.idle();
    assert.equal(f.head(), before, 'nothing lands on a failed review');
    // Each scan is past every backoff step and well inside the cap.
    for (let scan = 1; scan <= 6; scan++) {
      await f.hive.retryInfraHolds(Date.now() + scan * 2 * 60 * 60_000);
      await f.idle();
    }
    if (rerun === 'clean') {
      assert.deepEqual(calls, [tip]);
      assert.equal(f.head(), tip, "Lime's yes lands once the rerun passes");
      assert.equal(f.get().status, 'done');
    } else {
      assert.equal(calls.length, 2, 'reruns stop after one pass of the backoff ladder');
      assert.equal(f.head(), before);
      assert.equal(f.get().approveAction?.infraHold?.cause, 'review-service');
    }
  });
}

test('approved with the merge review unavailable: the merge lands without waiting', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'unavailable' } });
  f.hive.setMergeReviewer(rv);
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip, 'no review to wait for, so the approved head lands');
  assert.equal(f.get().status, 'done');
  assert.equal(rv.calls.length, 0, 'no review is started');
});

