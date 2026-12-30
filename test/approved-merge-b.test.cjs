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

test('no done after a rebase request: the Boss hears once the wait runs out and the held merge is dropped', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: TIMER_NEVER_FIRES_MS });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  assert.ok(f.get().approveAction.pendingRebase.requestedAt, 'the request time is recorded');
  assert.equal(f.bossMail().length, 1, 'only the red-test hold so far');
  expireHeldRebase(f);
  const boss = f.bossMail();
  assert.equal(boss.length, 2, 'the timeout adds one notice');
  assert.match(boss[1].body, /no done/i);
  assert.equal(f.get().status !== 'done' && isCardBlocked(f.get(), [f.get()]), true);
  assert.equal(f.get().approveAction, undefined, 'the Boss owns the merge now');
  const moved = f.head();
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  await f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`);
  assert.equal(f.head(), moved, 'a late done does not merge by itself');
});

// A done before the wait runs out cancels the rebase timeout. The check reads the timer itself (card los5ph) instead of
// sleeping past the wait: the timer is armed while the rebase is held, and gone once the done has merged, so it cannot fire.
test('a done before the wait runs out cancels the timeout', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: TIMER_NEVER_FIRES_MS });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  assert.equal(f.hive.rebaseTimers.has('c'), true, 'the rebase timeout is armed while the rebase is held');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  await f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`);
  assert.equal(f.get().status, 'done');
  assert.equal(f.hive.rebaseTimers.has('c'), false, 'the done cancelled the timeout');
  assert.equal(f.hive.rebaseTimers.size, 0, 'no rebase timer is left to fire');
  assert.equal(f.bossMail().length, 1, 'only the red-test hold notice, no timeout notice after the merge');
});

test('a held rebase survives a restart: the timeout re-arms from the recorded request time', async (t) => {
  const repos = makeRepos(t);
  const long = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const pendingRebase = { approvedAt: long, requestedAt: long, answer: 'good', approvedHead: TIP, patchIds: ['x'], attempts: 1 };
  const f = await floor(t, repos, { action: { pendingRebase } });
  f.hive.resumeApprovedRebaseTimers();
  await until(() => f.bossMail().length >= 1 && f.get().approveAction === undefined, 'the overdue request escalated');
  assert.equal(f.bossMail().length, 1, 'an overdue request escalates on resume');
  assert.match(f.bossMail()[0].body, /no done/i);
  assert.equal(f.get().approveAction, undefined);
});


test('a merge answer that leads with an approve word and carries a note does not merge: it goes to the Boss', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const before = f.head();
  const note = "but I don't see any issue with the 30fps video. That's what I would expect from that situation.";
  const route = f.answer(`Merge, ${note}`);
  assert.equal(route.boss, true, 'the hedged answer reaches the Boss');
  await f.idle();
  assert.equal(f.head(), before, 'the target did not move');
  assert.notEqual(f.get().status, 'done');
});

// ── Pushing the landed target ───────────────────────────────────────────────
function assertPushFailure(f, route, head) {
  const asks = f.get().humanQA.filter((item) => item.answers?.includes('Leave local'));
  assert.equal(asks.length, 1);
  assert.match(asks[0].q, /rejected by test hook/);
  assert.deepEqual(f.hive.logTail(100).filter((e) => e.kind === 'land-push').map(({ route, head, state }) => ({ route, head, state })), [
    { route, head, state: 'push-failed' }
  ]);
}

/** Drives the Camp suite queue and routing until `isDone` holds: the queue promise alone can pause while a later routing pass
 *  still queues the follow-up work (same race as harness-ff-merge-target's settleCampSuite). */
async function settleCampSuite(hive, isDone) {
  for (;;) {
    let last;
    do {
      last = hive.campSuiteQueue;
      await last;
      await hive.routeSettled();
    } while (last !== hive.campSuiteQueue);
    if (isDone()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const LATE_QUEUE_MS = 30;

test('a rejected push queued before quit is filed once by a fresh router', async (t) => {
  const repos = makeRepos(t);
  rejectPush(repos);
  const f = await floor(t, repos, { action: null, card: { humanQA: [] } });
  git('-C', repos.repo, 'merge', '--ff-only', BRANCH);
  const head = f.head();
  assert.equal(f.hive.landPush('close', repos.repo, TARGET, head, 'c', true).state, 'push-failed');
  assert.deepEqual(f.get().humanQA, []);
  const restarted = new HiveManager(() => f.home);
  restarted.startRouter();
  restarted.stopRouter();
  assertPushFailure(f, 'close', head);
  restarted.startRouter();
  restarted.stopRouter();
  assertPushFailure(f, 'close', head);
});

for (const upToDate of [false, true]) {
  test(`approval after integration when the target is ${upToDate ? 'up to date' : 'ahead'}`, async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos);
    // Integrate after the approval was requested, then advance the target past the approved head.
    git('-C', repos.repo, 'merge', '--ff-only', BRANCH);
    commit(repos.repo, 'later.txt', 'another change\n');
    const head = f.head();
    if (upToDate) git('-C', repos.repo, 'push', 'origin', TARGET);
    const prePush = path.join(repos.repo, '.git', 'hooks', 'pre-push');
    fs.writeFileSync(prePush, '#!/bin/sh\necho push >> "$0.pokes"\n', { mode: 0o755 });

    f.answer('good');
    await f.idle();

    assert.equal(f.get().status, 'done');
    assert.equal(repos.remoteHead(), head);
    assert.equal(f.get().humanQA.length, 1, 'the original approval is the only question');
    const calls = `${prePush}.pokes`;
    assert.equal(fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '', upToDate ? '' : 'push\n');
  });
}

// ── Not an approve ──────────────────────────────────────────────────────────

test('an ambiguous or negative answer goes to the Boss with the card untouched', async (t) => {
  for (const a of ['good but make it red', 'not yet', 'No, but make it red', 'merge, is it ready?']) {
    const repos = makeRepos(t);
    const f = await floor(t, repos);
    assert.deepEqual(f.answer(a), { assignee: null, boss: true }, a);
    await f.idle();
    assert.equal(f.head(), repos.base);
    assert.equal(f.get().status !== 'done' && isCardBlocked(f.get(), [f.get()]), true);
    assert.equal(f.hive.inbox('w1').length, 0);
    assert.equal(f.bossMail().length, 1);
  }
});

// ── Post-merge cleanup, behind the flag ─────────────────────────────────────

test('cleanup on: a clean merged worktree in the worker scratch is removed and the worker is asked to clear its own scratch', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { cleanup: true });
  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.equal(fs.existsSync(repos.wt), false, 'worktree removed');
  assert.doesNotMatch(git('-C', repos.repo, 'worktree', 'list'), /MD-worker/);
  assert.ok(git('-C', repos.repo, 'rev-parse', '--verify', `refs/heads/${BRANCH}`), 'the branch ref is kept');
  const mail = f.hive.inbox('w1').at(-1);
  assert.match(mail.body, /removed/i);
  assert.match(mail.body, /delete your own/i);
  assert.match(mail.body, /size/i);
});

test('cleanup on: a branch that already landed in a target that moved on still gets its clean worktree removed', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { cleanup: true });
  git('-C', repos.repo, 'merge', '-q', '--ff-only', BRANCH);
  commit(repos.repo, 'later.txt', 'target moved on\n');
  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.match(f.get().result, /already/);
  assert.equal(fs.existsSync(repos.wt), false, 'worktree removed');
});

test('a second good on a merge card whose action is spent does not merge again', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  assert.equal(f.answer('good').assignee, 'w1', 'the first good merges');
  await f.idle();
  assert.equal(f.get().approveAction, undefined, 'the action is spent');
  const merged = f.head();
  const mailBefore = f.hive.inbox('w1').length;
  const second = f.answer('good');
  await f.idle();
  assert.equal(second.assignee, null, 'the second good is not sent to the worker as a merge');
  assert.equal(second.boss, true, 'the second good goes to the Boss, who decides');
  assert.equal(f.head(), merged, 'the target does not move again');
  assert.equal(f.hive.inbox('w1').length, mailBefore, 'the worker gets no second merge mail');
});

test('Lime approving the ask of a net higher card is the only thing that records tokens.limeApproval', async (t) => {
  const repos = makeRepos(t);
  const higher = { ...TOKENS_FIELD, net: 'higher', adds: 'one wake' };
  const f = await floor(t, repos, { card: { tokens: higher, approvalRequired: true, netHigherHeld: true } });
  assert.equal(f.get().tokens.limeApproval, undefined, 'unapproved before Lime answers');
  f.answer('good');
  await f.idle();
  const card = f.get();
  assert.equal(card.status, 'done');
  assert.match(card.tokens.limeApproval, /^Lime approved the merge ask/);
});

// ── Cherry-pick test runs: off the main thread, the target held, the worktree closed out by patch id ──

test('target moved, the picked tests run in a child process: the answer returns before they end, a second approve waits for the run, and the merge lands after it', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('slow feature file', async () => {\n  await new Promise((r) => setTimeout(r, 1500));\n  assert.equal(fs.existsSync('src/feature.txt'), true);\n});\n");
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const moved = f.head();

  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  assert.ok(f.hive.approvedRuns.size > 0, 'the answer returned while the picked test run is still in flight');
  assert.equal(f.head(), moved, 'the target is untouched while the picked tests run');
  assert.equal(f.get().status, 'blocked', 'the card is not closed until the run ends');

  const mailed = f.bossMail().length;
  assert.deepEqual(f.answer('good'), { assignee: null, boss: false });
  assert.equal(f.bossMail().length, mailed, 'a second approve on the held repo mails nobody');

  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.equal(git('-C', repos.repo, 'show', 'HEAD:src/feature.txt'), 'feature work');
  assert.equal(repos.remoteHead(), f.head(), 'the landed pick was pushed');
});

test('target moves while the picked tests run: nothing untested lands on it, the commit that moved in is kept, and the card goes back to the worker to rebase', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', PASS_TEST_FILE);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  commit(repos.repo, 'later.txt', 'landed during the run\n');
  const during = f.head();
  await f.idle();
  assert.equal(f.head(), during, 'the commit that landed during the run is kept as the head');
  assert.equal(fs.existsSync(path.join(repos.repo, 'src/feature.txt')), false, 'no picked commit was put on top of it');
  assert.notEqual(f.get().status, 'done', 'the card is not closed');
  assert.equal(f.get().status, 'todo', 'the card goes back to the worker to rebase');
  assert.match(f.get().notes, /moved/);
  assert.equal(f.hive.inbox('w1').length, 0, 'the worker is not mailed');
});
