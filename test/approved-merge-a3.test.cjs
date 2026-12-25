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
const { logText } = require('../test-support/hive-log.cjs');

// ── ask_lime carries the action ─────────────────────────────────────────────

function ask(onApprove, resolveHeadFn = () => TIP) {
  const written = [];
  const r = askLime({
    hiveRoot: '/tmp/no-hive', agentId: 'god-1', cardId: 'c', kind: 'decision', questionMd: Q, onApprove, resolveHeadFn,
    outboxDir: '/tmp/no-hive/outbox', writeFileFn: (p, c) => written.push([p, c])
  });
  return { r, written };
}

test('ask_lime refuses a merge ask whose head is already in the target, writing nothing', (t) => {
  const repos = makeRepos(t);
  git('-C', repos.repo, 'merge', '--ff-only', BRANCH);
  const writes = [];
  const r = askLime({
    hiveRoot: repos.repo, agentId: 'boss', cardId: 'c', kind: 'decision', questionMd: Q,
    onApprove: { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET },
    writeFileFn: (p, c) => writes.push(p)
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /already merged into lime\/local/);
  assert.match(r.error, /kind "result"/);
  assert.deepEqual(writes, [], 'no outbox write');
});

test('ask_lime keeps a merge ask whose head is not yet in the target', (t) => {
  const repos = makeRepos(t);
  const writes = [];
  const r = askLime({
    hiveRoot: repos.repo, agentId: 'boss', cardId: 'c', kind: 'decision', questionMd: Q,
    onApprove: { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET },
    writeFileFn: (p) => writes.push(p)
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.warning, undefined);
  assert.equal(writes.length, 1);
});

test('target moved, the picked commit conflicts: the target goes back, the card goes back to the worker to rebase, and the Boss hears', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w1'] });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const moved = f.head();

  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  await f.idle();
  assert.equal(f.head(), moved, 'the target is restored after the conflicting pick');
  assert.equal(git('-C', repos.repo, 'status', '--porcelain'), '', 'no conflict left in the target tree');
  assert.ok(f.get().approveAction.pendingRebase, 'the approval is held for the retry');
  // Card 2478: the rebase is a card move, never mail into a live session.
  assert.equal(f.hive.inbox('w1').length, 0, 'the worker is not mailed');
  assert.equal(f.get().status, 'todo', 'the card goes back to the worker');
  assert.equal(f.get().review, undefined, 'a card awaiting review is derived-blocked and would not seed the fresh session');
  assert.match(f.get().notes, /rebase/i);
  assert.match(f.get().notes, /conflict/i);
  assert.deepEqual(f.fresh, [['w1', 'c']], 'the live worker starts fresh on the card');
  const boss = f.bossMail();
  assert.equal(boss.length, 1, 'the Boss hears the conflict');
  assert.match(boss[0].body, /conflict|rebase/i);
});

test('target moved, the worker is archived, several workers are free: the live one gets the card even when it is not first in registry order, and the Boss hears only the conflict', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w3'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  await f.hive.ensureAgent({ id: 'w3', name: 'Worker3', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w3', 'the live free worker is preferred over the earlier registry entry');
  assert.deepEqual(f.fresh, [['w3', 'c']]);
  assert.equal(f.bossMail().length, 1, 'one mail: the conflict, none for the pick');
});

// Card 2178: a busy owner is never waited on. A clean pick lands without it; a conflict goes to a free worker.
const busyOn = (f, agentId) => f.hive.writeTasks([...f.hive.tasks().tasks, {
  id: 'other', title: 'Other', assignee: agentId, status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-11-12T00:00:00Z'
}]);

test('owner busy on another card, the branch cherry-picks clean: merged with no rebase request, no move and nobody started', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w1', 'w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  busyOn(f, 'w1');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  // Card 3523: the hand-off released the assignee; the card stays its author's (no other worker took it).
  // 3523: a closed card gets its author back as assignee; the done drops the hand-off stamp.
  assert.equal(f.get().assignee, 'w1', 'the card did not move');
  assert.equal(f.get().handedOff, undefined);
  assert.equal(git('-C', repos.repo, 'show', 'HEAD:src/feature.txt'), 'feature work');
  assert.equal(f.hive.inbox('w1').filter((m) => /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'the busy owner is not mailed');
  assert.deepEqual(f.fresh, [], 'nobody is started');
});

test('owner busy on another card, the pick conflicts: the rebase goes to an idle worker, not the busy owner', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w1', 'w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  busyOn(f, 'w1');
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  const card = f.get();
  assert.equal(card.assignee, 'w2', 'an idle worker takes the rebase');
  assert.equal(card.status, 'todo');
  assert.ok(card.approveAction.pendingRebase, 'the approval is held for the retry');
  assert.match(card.notes, /busy/i, 'the note says why the owner was passed over');
  assert.deepEqual(f.fresh, [['w2', 'c']], 'the idle worker starts fresh on the card');
  assert.equal(f.hive.inbox('w1').length, 0, 'the busy owner is not mailed');
  assert.equal(f.hive.tasks().tasks.find((x) => x.id === 'other').status, 'doing', 'the owner keeps its own card');
});

test('target moved, the pick conflicts, the worker is archived, two workers are free: the live one takes the rebase', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w3'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  await f.hive.ensureAgent({ id: 'w3', name: 'Worker3', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w3');
  assert.deepEqual(f.fresh, [['w3', 'c']]);
  assert.match(f.bossMail()[0].body, /w3 was asked to rebase/);
});

// Card loqwzx: the Boss mail for a conflicted rebase carries the conflict reason, and says "not live" only when the pick is not.
async function conflictedRebase(t, live) {
  const repos = makeRepos(t);
  const f = await floor(t, repos, live ? { live: ['w2'] } : {});
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  f.answer('good');
  await f.idle();
  return f;
}

test('target moved, the pick conflicts, the worker is archived: a free worker outside the card project or kinds is skipped for the eligible one', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2', 'w3', 'w4'] });
  for (const id of ['w2', 'w3', 'w4']) await f.hive.ensureAgent({ id, name: id, provider: 'claude', cwd: f.home });
  const access = {
    w2: { kinds: ['code'], projects: ['OtherProject'] },
    w3: { kinds: ['research'], projects: ['PokeCamp'] },
    w4: { kinds: ['code'], projects: ['PokeCamp'] }
  };
  f.hive.setPoolWorkerConfigSource((id) => access[id]);
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w4', 'only the worker whose project and kinds fit takes the rebase');
});

test('target moved, the pick conflicts, the worker is archived and the only free worker does not fit the card: the Boss hears it, the misfit is not handed the rebase', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'w2', provider: 'claude', cwd: f.home });
  f.hive.setPoolWorkerConfigSource((id) => (id === 'w2' ? { kinds: ['code'], projects: ['OtherProject'] } : undefined));
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.notEqual(f.get().assignee, 'w2');
  assert.equal(f.bossMail().length, 1);
  assert.match(f.get().notes, /did not merge/i);
});

const conflictMoved = (repos) => {
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
};


test('target moved, no conflict (scoped tests red), the worker is archived and the only free worker is not live: one Boss mail names w2, the red tests and "not live"', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('no other file', () => assert.equal(fs.existsSync('other.txt'), false));\n");
  const f = await floor(t, repos);
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2');
  assert.deepEqual(f.fresh, [], 'a worker that is not live is not started');
  const mail = f.bossMail();
  assert.equal(mail.length, 1, 'exactly one Boss mail');
  assert.match(mail[0].body, /scoped tests are red/);
  assert.match(mail[0].body, /w2 was asked to rebase but is not live, so it starts only when it next wakes/);
});

test('a cherry-picked branch is not asked to rebase: its handoff is already on the target by patch id', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  cherryPickLater(repos.repo, git('-C', repos.wt, 'rev-parse', 'HEAD'));
  const landed = git('-C', repos.repo, 'rev-parse', 'HEAD');

  f.answer('good');
  await f.idle();

  assert.equal(f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'no rebase request for a cherry-picked branch');
  assert.equal(f.head(), landed, 'the target is not moved again');
  assert.equal(f.get().status, 'done', 'the card closes on the patch-identical copy');
});

test('a cherry-picked branch with the target moved on since is not asked to rebase on approve', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  cherryPickLater(repos.repo, git('-C', repos.wt, 'rev-parse', 'HEAD'));
  commit(repos.repo, 'later.txt', 'someone else merged after the cherry-pick\n');

  f.answer('good');
  await f.idle();

  assert.equal(f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'the patches are already on the target');
  assert.equal(f.get().status, 'done');
});

test('a rebase that changes what Lime approved goes to the Boss instead of merging', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'moved\n');
  assert.equal(f.answer('good').boss, true);
  await f.idle();
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  commit(repos.wt, 'src/extra.txt', 'not in the approved change\n');
  const before = f.head();
  await f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`);
  assert.equal(f.head(), before, 'no merge');
  assert.equal(f.get().status !== 'done' && isCardBlocked(f.get(), [f.get()]), true);
  const boss = f.bossMail();
  assert.equal(boss.length, 2, 'the red hold, then the change-differs refusal');
  assert.match(boss[1].body, /differ|changed/i);
});
