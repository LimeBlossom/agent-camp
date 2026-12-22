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
for (const route of ['auto-merge', 'close', 'review-passed', 'held-done']) {
  test(`${route} files one push-failure ASK ME after writing the card outcome`, async (t) => {
    const repos = makeRepos(t, { campSuite: true });
    rejectPush(repos);
    const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
    const reviewPassed = { repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head };
    const brief = `Branch ${BRANCH} @ ${head} (worktree ${repos.wt}).`;
    const f = await floor(t, repos, { camp: true, action: null, card: {
      brief, humanQA: [], branch: BRANCH,
      ...(route === 'review-passed' ? { reviewPassed } : {}),
      ...(route === 'held-done' ? { status: 'doing', testsReady: { branch: BRANCH, worktree: repos.wt, head, then: 'handoff', uncovered: [], declaredAt: new Date().toISOString() } } : {})
    } });
    // Forced interleaving: the first suite job is queued a macrotask late, as a later routing pass can queue it. A bare
    // `await campSuiteQueue` returns before the job exists (the target is not landed yet); settleCampSuite waits it out.
    { const queue = f.hive.queueCampSuite.bind(f.hive); let late = true;
      f.hive.queueCampSuite = (...a) => { if (!late) return queue(...a); late = false; setTimeout(() => queue(...a), LATE_QUEUE_MS); }; }
    const bossPatch = async (body) => {
      fs.writeFileSync(path.join(f.hive.root(), 'agents', 'god-1', 'outbox', 'card-patch.json'),
        JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c', ...body } }));
      await f.hive.routeSettled();
    };
    const doneText = `${brief}\n# tests 1\n# pass 1\n# fail 0`;
    if (route === 'close') {
      await bossPatch({ status: 'done', result: 'Boss approved the close', tokens: TOKENS_FIELD });
    } else if (route === 'review-passed') {
      f.hive.mergeReviewPassedOnDone('w1', f.hive.normalize({ to: 'boss', act: 'done', subject: 'c done', body: doneText }, 'w1'));
      await f.idle();
    } else {
      await f.workerDone(doneText);
      if (route === 'held-done') {
        assert.equal(f.head(), repos.base, 'the done is held until Boss review');
        await bossPatch({ reviewPassed });
        await f.hive.routeSettled();
      }
    }
    await settleCampSuite(f.hive, () => f.head() === head
      && f.hive.logTail(100).some((e) => e.kind === 'land-push')
      && (route === 'auto-merge' || f.get().status === 'done'));

    assert.equal(f.head(), head);
    assert.equal(repos.remoteHead(), repos.base);
    // The plain auto-merge lands the branch and leaves the close to the Boss: its card write is the merge note.
    if (route === 'auto-merge') assert.match(f.get().notes, /merged \w+ into lime\/local/);
    else assert.equal(f.get().status, 'done');
    if (route === 'close') {
      assert.equal(f.get().closeMerge.state, 'merged');
      assert.equal(f.get().result, 'Boss approved the close');
    } else if (route === 'held-done' || route === 'review-passed') {
      assert.match(f.get().result, /Push of .* failed/);
    }
    // The held done replays through the auto-merge, which already pushed: the close reuses that land, so one push.
    assertPushFailure(f, route === 'held-done' ? 'auto-merge' : route, head);
  });
}

test('a push failure asks again after Lime answers, including on the same head', async (t) => {
  const repos = makeRepos(t);
  rejectPush(repos);
  const f = await floor(t, repos);
  f.answer('good');
  await f.idle();
  const head = f.head();
  const ask = () => f.hive.landPush('approved-merge', repos.repo, TARGET, head, 'c');
  ask();
  assert.equal(f.get().humanQA.length, 2, 'a repeated failure shares the open question');
  const question = f.get().humanQA[1].q;
  f.answer('Leave local', question);
  ask();
  assert.equal(f.get().humanQA.length, 3);
  assert.equal(f.get().humanQA[1].a, 'Leave local');
  assert.equal(f.get().humanQA[2].q, question);
  assert.equal(f.get().humanQA[2].a, undefined);
});

test('a repeated push failure with no card, or a refused card patch, mails the Boss once', async (t) => {
  const repos = makeRepos(t);
  rejectPush(repos);
  const f = await floor(t, repos, { action: null, card: { humanQA: [] } });
  git('-C', repos.repo, 'merge', '--ff-only', BRANCH);
  const head = f.head();
  const pushMail = () => f.bossMail().filter((m) => m.subject === 'Push failed after a merge');
  for (const cardId of [undefined, 'missing-card']) {
    f.hive.landPush('merge-tool', repos.repo, TARGET, head, cardId);
    f.hive.landPush('merge-tool', repos.repo, TARGET, head, cardId);
  }
  assert.equal(pushMail().length, 2, 'one mail for no card, one for the unknown card');
  f.hive.patchTask = () => false;
  f.hive.landPush('close', repos.repo, TARGET, head, 'c');
  f.hive.landPush('close', repos.repo, TARGET, head, 'c');
  assert.equal(pushMail().length, 3, 'the refused-patch fallback mails once');
  assert.deepEqual(f.get().humanQA, []);
});

test('a push of an unrelated target does not re-mail a still-failing push with no card', async (t) => {
  const repos = makeRepos(t);
  fs.writeFileSync(path.join(repos.remote, 'hooks', 'pre-receive'),
    `#!/bin/sh\nwhile read old new ref; do [ "$ref" = "refs/heads/${TARGET}" ] && { echo "rejected by test hook" >&2; exit 1; }; done\nexit 0\n`, { mode: 0o755 });
  const f = await floor(t, repos, { action: null, card: { humanQA: [] } });
  git('-C', repos.repo, 'merge', '--ff-only', BRANCH);
  const head = f.head();
  const pushMail = () => f.bossMail().filter((m) => m.subject === 'Push failed after a merge');
  assert.equal(f.hive.landPush('merge-tool', repos.repo, TARGET, head).state, 'push-failed');
  assert.equal(pushMail().length, 1);
  git('-C', repos.repo, 'branch', 'other', head);
  git('-C', repos.repo, 'push', '-u', 'origin', 'other');
  assert.equal(f.hive.landPush('merge-tool', repos.repo, 'other', head).state, 'pushed');
  assert.equal(f.hive.landPush('merge-tool', repos.repo, TARGET, head).state, 'push-failed');
  assert.equal(pushMail().length, 1, 'the Boss is not mailed again for the still-failing target');
});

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

test('an approved merge push is never forced and a rejected push is asked to Lime, leaving the target merged', async (t) => {
  const repos = makeRepos(t);
  rejectPush(repos);
  const f = await floor(t, repos);
  const branchHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: false });
  await f.idle();
  assert.equal(f.head(), branchHead, 'the target stays fast-forwarded (no undo, no force)');
  assert.equal(repos.remoteHead(), repos.base, 'the remote is untouched');
  assert.equal(f.get().status, 'done');
  assert.equal(f.bossMail().length, 0, 'Camp asks Lime; the Boss is not mailed to push by hand');
  assert.match(f.get().result, /push failed/i);
  assertPushFailure(f, 'approved-merge', branchHead);
  for (const m of f.hive.inbox('w1')) assert.doesNotMatch(m.body, /push failed|pushed|rejected by test hook/i, 'Camp files the push failure as an ASK ME for Lime');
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

test('an approved merge with no upstream pushes nothing and says so', async (t) => {
  const repos = makeRepos(t);
  git('-C', repos.repo, 'branch', '--unset-upstream');
  const f = await floor(t, repos);
  const branchHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: false });
  await f.idle();
  assert.equal(f.head(), branchHead);
  assert.equal(repos.remoteHead(), repos.base, 'nothing to push to');
  assert.equal(f.get().status, 'done');
  assert.match(f.get().result, /no upstream/i);
  assert.equal(f.hive.inbox('w1').length, 0);
});

test('the approve ask text no longer says nothing is pushed', () => {
  const { approveReplyLine } = loadTs('src/main/approvedMerge.ts');
  const line = approveReplyLine({ type: 'merge', repo: '/r', worktree: '/w', branch: BRANCH, target: TARGET, head: TIP });
  assert.doesNotMatch(line, /nothing is pushed/i);
  assert.match(line, /push/i);
});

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

// Card 3523: the hand-off released the card, so a change request sends it back to the pool, its author preferred.
test('a change request sends the released card back to the pool with the answer in its notes, its author preferred', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.answer('make the tail longer');
  await f.idle();
  assert.equal(f.head(), repos.base);
  assert.equal(f.get().status, 'todo');
  assert.ok(!f.get().assignee, 'back in the pool');
  assert.equal(f.get().preferredAssignee, 'w1');
  assert.match(String(f.get().notes), /make the tail longer/);
  assert.equal(f.hive.inbox('w1').length, 0, 'the worker is not mailed');
  assert.equal(f.get().approveAction, undefined, 'a send-back spends the action');
});

test('an action bound to an older question is ignored', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: { q: '**An older question?**' } });
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), repos.base, 'no merge from a stale action');
});

// ── Fallback: answers on cards in merge review without an action ─────────────

test('fallback: an approve on a card in merge review without an action goes to the Boss and does not reopen it', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { review: { requestedAt: '2026-11-12T00:00:00Z' } } });
  assert.deepEqual(f.answer('good'), { assignee: null, boss: true });
  await f.idle();
  assert.equal(f.get().status !== 'done' && isCardBlocked(f.get(), [f.get()]), true);
  assert.equal(f.hive.inbox('w1').length, 0);
  assert.equal(f.bossMail().length, 1);
});

test('fallback: any other answer on a card in merge review keeps it blocked and notifies Boss only', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { review: { requestedAt: '2026-11-12T00:00:00Z' } } });
  const r = f.answer('make the tail longer');
  await f.idle();
  assert.deepEqual(r, { assignee: null, boss: true });
  assert.equal(f.get().status !== 'done' && isCardBlocked(f.get(), [f.get()]), true);
  assert.equal(f.hive.inbox('w1').length, 0);
  assert.equal(f.bossMail().length, 1);
});

test('ask_lime warns when asking a decision on a card in merge review without on_approve', (t) => {
  const hiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ask-await-'));
  t.after(() => fs.rmSync(hiveRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: [{ id: 'c-await', title: 't', status: 'blocked', review: { requestedAt: '2026-11-12T00:00:00Z' }, notes: ['awaiting boss merge'] }]
  }));
  const res = askLime({
    hiveRoot,
    agentId: 'boss',
    cardId: 'c-await',
    kind: 'decision',
    questionMd: '**Merge this?** Ready.',
    answers: 'yes_no'
  });
  assert.equal(res.ok, true);
  assert.match(res.warning ?? '', /merge review and has no on_approve/i);
  assert.match(res.warning ?? '', /rebase \+ retry/i);
});

test('fallback: a card not awaiting merge keeps the old routing (worker only)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { notes: 'worker asked a question' } });
  assert.deepEqual(f.answer('make the tail longer'), { assignee: 'w1', boss: false });
  await f.idle();
  assert.equal(f.bossMail().length, 0);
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

test('cleanup on: untracked files in the worker worktree do not stop the fast-forward, and the worktree is kept', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { cleanup: true });
  put(repos.wt, 'scratch-notes.txt', 'mine\n');
  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: false });
  await f.idle();
  assert.equal(f.head(), git('-C', repos.wt, 'rev-parse', 'HEAD'));
  assert.ok(fs.existsSync(path.join(repos.wt, 'scratch-notes.txt')), 'nothing deleted');
  assert.match(f.hive.inbox('w1').at(-1).body, /kept your worktree/);
  assert.match(f.hive.inbox('w1').at(-1).body, /untracked: scratch-notes\.txt/);
});

test('cleanupMergedWorktree keeps a merged worktree that gained untracked files, changes or commits after the merge', (t) => {
  const { cleanupMergedWorktree } = loadTs('src/main/approvedMerge.ts');
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  git('-C', repos.repo, 'merge', '-q', '--ff-only', head);
  const o = { repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head, workerId: 'w1', scratchRoot: repos.scratch };

  put(repos.wt, 'scratch-notes.txt', 'mine\n');
  let r = cleanupMergedWorktree(o);
  assert.equal(r.removed, false);
  assert.match(r.reason, /untracked/);
  fs.unlinkSync(path.join(repos.wt, 'scratch-notes.txt'));

  put(repos.wt, 'base.txt', 'edited\n');
  r = cleanupMergedWorktree(o);
  assert.equal(r.removed, false);
  assert.match(r.reason, /uncommitted/);
  git('-C', repos.wt, 'checkout', '-q', '--', 'base.txt');

  commit(repos.wt, 'src/later.txt', 'after the merge\n');
  r = cleanupMergedWorktree(o);
  assert.equal(r.removed, false);
  assert.match(r.reason, /tip moved/);
  assert.ok(fs.existsSync(repos.wt), 'every refusal leaves the worktree in place');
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

test('every module reads the scratch root from the one MD_HIVE_SCRATCH_ROOT setting', () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  const offenders = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))
    .filter((f) => /process\.env\.HIVE_SCRATCH_ROOT\b/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(offenders, []);
});

test("cleanup on: a worktree outside the worker's own scratch folder is kept", async (t) => {
  const repos = makeRepos(t, { worker: 'w2' });
  const f = await floor(t, repos, { cleanup: true });
  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.ok(fs.existsSync(repos.wt), 'another agent folder is never touched');
  assert.match(f.hive.inbox('w1').at(-1).body, /kept/i);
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

test('Lime\'s good on a net higher card whose tokens moved after the ask records no approval and merges nothing', async (t) => {
  const repos = makeRepos(t);
  const higher = { ...TOKENS_FIELD, net: 'higher', adds: 'one wake' };
  const f = await floor(t, repos, { card: { tokens: higher, approvalRequired: true, netHigherHeld: true }, action: { tokensAtAsk: TOKENS_FIELD } });
  const before = f.head();
  const r = f.answer('good');
  assert.equal(r.boss, true, 'the Boss is mailed');
  assert.equal(f.get().tokens.limeApproval, undefined, 'Lime approved tokens he was not shown');
  assert.equal(f.get().status, 'blocked');
  assert.equal(f.head(), before, 'the target does not move');
  assert.match(f.bossMail().map((m) => m.body).join('\n'), /Token cost changed after the ask/);
});

test('Lime\'s good on a net higher ask still stands when only the tokens text changed after the ask', async (t) => {
  const repos = makeRepos(t);
  const higher = { ...TOKENS_FIELD, net: 'higher', adds: 'one wake' };
  const f = await floor(t, repos, { card: { tokens: higher, approvalRequired: true, netHigherHeld: true } });
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : { ...x, tokens: { ...higher, adds: 'three wakes', reason: 'rederived from the diff' } }));
  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.match(f.get().tokens.limeApproval, /^Lime approved the merge ask/);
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

  assert.deepEqual(f.answer('good'), { assignee: null, boss: true });
  assert.match(f.bossMail().at(-1).body, /busy/i, 'a second approve on the held repo goes to the Boss');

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

