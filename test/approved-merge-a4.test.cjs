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

test('target moved, the pick conflicts, the worker is archived: the card moves to a live free worker with the rebase brief and the rebase is logged', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2', 'the archived worker no longer holds the card');
  assert.equal(f.get().status, 'todo');
  assert.ok(f.get().approveAction.pendingRebase, 'the approval is held for the retry');
  assert.match(f.get().notes, /rebase/i);
  assert.match(f.get().notes, /conflict/i);
  assert.deepEqual(f.fresh, [['w2', 'c']], 'the new worker starts fresh on the card');
  await f.hive.flushWrites();
  const rows = logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(rows.some((r) => r.kind === 'approved-merge-rebase' && r.id === 'c'), 'the rebase is logged');
  assert.equal(f.bossMail().length, 1, 'the Boss hears it');
});

test('target moved, the pick conflicts, the worker is switched off: the card moves to a live free worker', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setAgentOff((id) => id === 'w1');
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2', 'the switched-off worker no longer holds the card');
  assert.equal(f.get().status, 'todo');
  assert.deepEqual(f.fresh, [['w2', 'c']]);
});

// Card 2178: a busy owner is never waited on. A clean pick lands without it; a conflict goes to a free worker.
const busyOn = (f, agentId) => f.hive.writeTasks([...f.hive.tasks().tasks, {
  id: 'other', title: 'Other', assignee: agentId, status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-11-12T00:00:00Z'
}]);

test('the worker is archived and the branch fast-forwards: the approve still merges, pushes and closes the card, with no move and no Boss mail', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  const branchHead = git('-C', repos.wt, 'rev-parse', 'HEAD');

  f.answer('good');
  await f.idle();
  assert.equal(f.head(), branchHead, 'target fast-forwarded to the branch tip');
  assert.equal(repos.remoteHead(), branchHead, 'the target was pushed');
  const card = f.get();
  assert.equal(card.status, 'done');
  // 3523: a closed card gets its author back as assignee; the done drops the hand-off stamp.
  assert.equal(card.assignee, 'w1', 'the card did not move');
  assert.equal(card.handedOff, undefined);
  assert.equal(card.approveAction, undefined, 'the action is spent');
  assert.equal(f.bossMail().length, 0, 'the Boss is not pulled in');
  assert.deepEqual(f.fresh, [], 'nobody is started');
});

test('target moved, the pick conflicts, the worker is archived: the Boss mail carries the why and names the worker who rebases', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  const mail = f.bossMail();
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /could not land w1\/feature on lime\/local: .*conflict/);
  assert.match(mail[0].body, /w2 was asked to rebase; the held merge retries on its done\./);
  assert.match(f.get().notes, /w2 rebases \(moved from w1, who is unavailable\)/);
});

test('target moved, the pick conflicts, the worker is archived, the only free worker is not live: the card still moves to it and the Boss mail says why and who', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w9'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2');
  assert.deepEqual(f.fresh, [], 'a worker that is not live is not started');
  const mail = f.bossMail();
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /conflict/);
  assert.match(mail[0].body, /w2 was asked to rebase but is not live, so it starts only when it next wakes; the held merge retries on its done\./);
});

test('target moved, the pick conflicts, the worker is archived and the only free worker is not live: the card moves and the Boss is told the pick is not live', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2');
  assert.equal(f.bossMail().length, 1, 'the Boss hears the pick is not live');
  assert.match(f.bossMail()[0].body, /w2[^]*not live/i);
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

test('target moved, the pick conflicts, the worker is archived and nobody is free: the Boss hears it, never silence', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.bossMail().length, 1);
  assert.match(f.bossMail()[0].body, /archived|no free|unavailable/i);
  assert.match(f.get().notes, /did not merge|archived|unavailable/i);
});

const conflictMoved = (repos) => {
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
};

test('target moved, the pick conflicts, the worker is switched OFF: the card moves to a live free worker with the rebase logged', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  f.hive.setAgentOff((id) => id === 'w1');
  conflictMoved(repos);

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2', 'the OFF worker no longer holds the card');
  assert.equal(f.get().status, 'todo');
  assert.ok(f.get().approveAction.pendingRebase, 'the approval is held for the retry');
  assert.deepEqual(f.fresh, [['w2', 'c']], 'the new worker starts fresh on the card');
  await f.hive.flushWrites();
  const rows = logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(rows.some((r) => r.kind === 'approved-merge-rebase' && r.id === 'c'), 'the rebase is logged');
});

test('target moved, the pick conflicts, the worker is on hold: the card moves to a live free worker with the rebase logged', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w2'] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  assert.equal(f.hive.setAgentHold('w1', true).ok, true);
  conflictMoved(repos);

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2', 'the held worker no longer holds the card');
  assert.equal(f.get().status, 'todo');
  assert.ok(f.get().approveAction.pendingRebase, 'the approval is held for the retry');
  assert.deepEqual(f.fresh, [['w2', 'c']], 'the new worker starts fresh on the card');
  await f.hive.flushWrites();
  const rows = logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(rows.some((r) => r.kind === 'approved-merge-rebase' && r.id === 'c'), 'the rebase is logged');
});

test('target moved, the picked commit lands but the scoped tests fail: the target goes back, the card goes back to the worker to rebase, and the Boss hears', async (t) => {
  const repos = makeRepos(t);
  // The picked branch adds a test that the moved target breaks (other.txt must be absent).
  commit(repos.wt, 'test/feature.test.cjs', "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('no other file', () => assert.equal(fs.existsSync('other.txt'), false));\n");
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const moved = f.head();

  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  await f.idle();
  assert.equal(f.head(), moved, 'the target is restored after the red test');
  assert.ok(f.get().approveAction.pendingRebase, 'the approval is held for the retry');
  assert.equal(f.hive.inbox('w1').length, 0, 'the worker is not mailed');
  assert.equal(f.get().status, 'todo');
  assert.match(f.get().notes, /red|fail/i);
  assert.equal(f.bossMail().length, 1, 'the Boss hears the red test');
});

test('a done card whose branch was cherry-picked gets no rebase request', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { status: 'done' } });
  cherryPickLater(repos.repo, git('-C', repos.wt, 'rev-parse', 'HEAD'));
  commit(repos.repo, 'other.txt', 'target moved\n');

  f.answer('good');
  await f.idle();

  assert.equal(f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'a done card is never sent to rebase');
});

test('a pinned head that no longer matches the branch goes to the Boss', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: { head: repos.base } });
  assert.deepEqual(f.answer('good'), { assignee: null, boss: true });
  await f.idle();
  assert.equal(f.head(), repos.base);
  assert.match(f.bossMail()[0].body, /head|moved since/i);
});
