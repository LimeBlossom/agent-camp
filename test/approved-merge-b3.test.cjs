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

test('every module reads the scratch root from the one MD_HIVE_SCRATCH_ROOT setting', () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  const offenders = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))
    .filter((f) => /process\.env\.HIVE_SCRATCH_ROOT\b/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(offenders, []);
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
