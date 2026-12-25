'use strict';

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const {
  test,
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

// A clean cherry-pick whose context drifted has no patch-id twin on the target: the closeout knows the tree by the head it picked.
const LINES = (changed) => Array.from({ length: 10 }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';

/** The worker branch changes line 5 of a file the target holds; `drift` then changes line 3 on the target. */
function driftRepos(t) {
  const repos = makeRepos(t);
  commit(repos.repo, 'src/lines.txt', LINES({}));
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  commit(repos.wt, 'src/lines.txt', LINES({ 5: 'the worker changed this' }));
  return { ...repos, drift: () => commit(repos.repo, 'src/lines.txt', LINES({ 3: 'someone else changed this' })) };
}

async function assertPickedAndRemoved(f, repos) {
  await f.idle();
  assert.equal(f.get().status, 'done', f.get().notes);
  assert.match(git('-C', repos.repo, 'cherry', TARGET, BRANCH), /^\+ /m, 'the drifted context leaves a commit with no patch-id twin');
  assert.ok(!fs.existsSync(repos.wt), JSON.stringify(f.hive.inbox('w1').map((m) => m.body)));
}

test('cleanup on: a clean pick whose context drifted still removes the worktree at the approved head', async (t) => {
  const repos = driftRepos(t);
  const f = await floor(t, repos, { cleanup: true });
  repos.drift();
  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  await assertPickedAndRemoved(f, repos);
});

test('cleanup on: a head rebased after the approval and picked with drifted context removes the worktree', async (t) => {
  const repos = driftRepos(t);
  const approved = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const ids = loadTs('src/main/approvedMerge.ts').patchIds(repos.repo, `${TARGET}..${approved}`);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  const at = new Date().toISOString();
  const f = await floor(t, repos, { cleanup: true, action: { head: approved, pendingRebase: { approvedAt: at, requestedAt: at, answer: 'good', approvedHead: approved, patchIds: ids, attempts: 1 } } });
  repos.drift();
  await f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`);
  await assertPickedAndRemoved(f, repos);
});
