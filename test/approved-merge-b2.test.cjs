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
    questionMd: '**Merge the title screen?** Ready.',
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

test("cleanup on: a worktree outside the worker's own scratch folder is kept", async (t) => {
  const repos = makeRepos(t, { worker: 'w2' });
  const f = await floor(t, repos, { cleanup: true });
  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.ok(fs.existsSync(repos.wt), 'another agent folder is never touched');
  assert.match(f.hive.inbox('w1').at(-1).body, /kept/i);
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
