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

test('an answer that defers the merge ("not now", "later", "until CI") is not an approval', () => {
  for (const a of ['merge, not now', 'good, later', 'lgtm - until CI passes', 'merge, but later', 'ship it, merge it later', 'good (later)', 'approved: only until the tests are green', 'merge, but not now', 'not now', 'later', 'until CI passes',
    'merge, but only until CI passes', 'merge, but just later', 'merge, do it later', 'good, do this later']) {
    assert.notEqual(classifyApproveAnswer(a), 'approve', a);
  }
});

test('an answer that sets a condition on the merge ("after CI passes", "once CI is green") is not an approval', () => {
  for (const a of ['merge, after CI passes', 'merge, once CI is green', 'good, when CI passes', 'merge, but only after CI passes', 'lgtm (once the tests are green)', 'approved: just once CI is green']) {
    assert.notEqual(classifyApproveAnswer(a), 'approve', a);
  }
});

// ── ask_lime carries the action ─────────────────────────────────────────────

function ask(onApprove, resolveHeadFn = () => TIP) {
  const written = [];
  const r = askLime({
    hiveRoot: '/tmp/no-hive', agentId: 'god-1', cardId: 'c', kind: 'decision', questionMd: Q, onApprove, resolveHeadFn,
    outboxDir: '/tmp/no-hive/outbox', writeFileFn: (p, c) => written.push([p, c])
  });
  return { r, written };
}

test('ask_lime on_approve puts a merge action on the patch and tells Lime the fixed reply', () => {
  const action = { type: 'merge', repo: '/r/main', worktree: '/s/w1/wt', branch: BRANCH, target: TARGET };
  const { r, written } = ask(action);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.patchPayload.body.approveAction, { ...action, head: TIP }, 'the branch tip at ask time is pinned');
  assert.ok(r.formattedQuestion.includes(TIP.slice(0, 8)), 'the reply line names the sha Lime approves');
  assert.equal(ask({ ...action, head: TIP.slice(0, 10) }).r.patchPayload.body.approveAction.head, TIP, 'a short pin is stored as the full tip');
  assert.equal(written.length, 1);
  assert.match(r.formattedQuestion, /\bgood\b/);
  assert.ok(r.formattedQuestion.includes(BRANCH) && r.formattedQuestion.includes(TARGET), 'the reply line names branch and target');
  assert.match(r.formattedQuestion, /pushes? (it|the target)|then push/i);
  assert.doesNotMatch(r.formattedQuestion, /nothing is pushed/i);
  const plain = askLime({ hiveRoot: '/tmp/no-hive', agentId: 'god-1', cardId: 'c', kind: 'decision', answers: 'yes_no', questionMd: Q, outboxDir: '/tmp/x', writeFileFn: () => {} });
  assert.equal(plain.ok, true);
  assert.equal(plain.patchPayload.body.approveAction, undefined, 'no action without on_approve');
});

test('approval without a PokeCamp typed tokens field leaves the target untouched', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { result: undefined, tokens: undefined } });
  assert.deepEqual(f.answer('good'), { assignee: null, boss: true });
  await f.idle();
  assert.equal(f.get().status !== 'done' && isCardBlocked(f.get(), [f.get()]), true);
  assert.equal(f.get().approveAction, undefined, 'the failed approval is spent');
  assert.equal(f.head(), repos.base);
  await f.hive.routeSettled();
  assert.equal(f.bossMail().length, 1);
  assert.match(f.bossMail()[0].body, /typed tokens field/);
});

test('target moved, the branch cherry-picks clean: the harness lands it on the answer, runs the scoped tests, and mails the worker no rebase', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('feature file', () => assert.equal(fs.existsSync('src/feature.txt'), true));\n");
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const moved = f.head();

  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  await f.idle();
  assert.notEqual(f.head(), moved, 'the approved commit was cherry-picked onto the moved target');
  assert.equal(git('-C', repos.repo, 'show', 'HEAD:src/feature.txt'), 'feature work');
  assert.equal(git('-C', repos.repo, 'log', '-1', '--format=%s', 'HEAD'), 'test/feature.test.cjs', 'the picked commit keeps its message');
  assert.equal(f.get().status, 'done');
  assert.equal(f.get().approveAction, undefined);
  assert.equal(repos.remoteHead(), f.head(), 'the cherry-picked target was pushed');
  assert.equal(f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'no rebase request for a clean pick');
  assert.equal(f.hive.inbox('w1').filter((m) => /merged/i.test(m.body)).length, 0, 'the worker is not mailed a pure merge notice');
  const boss = f.bossMail();
  assert.equal(boss.length, 1, 'the Boss hears the landed merge');
  assert.match(boss[0].body, /cherry-pick/i);
});

// Card 2178: a busy owner is never waited on. A clean pick lands without it; a conflict goes to a free worker.
const busyOn = (f, agentId) => f.hive.writeTasks([...f.hive.tasks().tasks, {
  id: 'other', title: 'Other', assignee: agentId, status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-11-12T00:00:00Z'
}]);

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

const conflictMoved = (repos) => {
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
};

test('target moved, the pick fails on an untracked file in the target: the approval is held as a target-repo infra failure (card 5370)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  // An untracked file where the pick writes: git refuses the pick, with no conflict in the index.
  put(repos.repo, 'src/feature.txt', 'untracked\n');
  const moved = f.head();

  assert.deepEqual(f.answer('good'), { assignee: null, boss: false });
  await f.idle();
  assert.equal(f.head(), moved, 'the target is untouched');
  assert.equal(f.hive.inbox('w1').length, 0, 'the worker is not mailed');
  assert.equal(f.get().approveAction?.infraHold?.cause, 'target-repo', 'the approval is kept for a retry');
  assert.match(f.get().approveAction.infraHold.reason, /not a conflict|untracked|overwritten/i);
  assert.equal(f.bossMail().length, 0);
});

for (const { name, subject, body, secondHeld, otherAssignee = 'w1', merges } of [
  { name: 'subject takes precedence over the second held card in test evidence', subject: 'c rebased', body: 'Tests: card-other, 5/5 pass', secondHeld: true, merges: true },
  { name: 'implementation declaration takes precedence over the second held card in test evidence', subject: 'Rebase complete', body: 'Implemented c after rebasing.\nTests: card-other, 5/5 pass', secondHeld: true, merges: true },
  { name: 'an explicit target without held approval leaves the only held approval parked', subject: 'card-other rebased', body: 'Tests: c, 5/5 pass', secondHeld: false, merges: false },
  { name: 'conflicting explicit targets leave the only held approval parked', subject: 'c rebased', body: 'Implemented card-other.\nTests: 5/5 pass', secondHeld: false, merges: false },
  { name: 'a card id in the subject selects one of two held approvals', subject: 'c rebase complete', body: 'Rebased the branch.\nTests: 5/5 pass', secondHeld: true, merges: true },
  { name: 'an unnamed Done still retries the only held approval among blocked cards', subject: 'Rebase complete', body: 'Tests: 5/5 pass', secondHeld: false, merges: true },
  // Card 2478: the held card is its worker's own open (todo) card, so that worker's done is about it; another worker's card id is not its to name.
  { name: "another worker's card id in the subject does not stop the worker's own held approval", subject: 'card-other rebased', body: 'Tests: c, 5/5 pass', secondHeld: false, otherAssignee: 'w2', merges: true }
]) {
  test(`held approval: ${name}`, async (t) => {
    const repos = makeRepos(t);
    commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
    const f = await floor(t, repos);
    commit(repos.repo, 'other.txt', 'target moved\n');
    const before = f.head();
    assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  await f.idle();
    const held = f.get();
    assert.ok(held.approveAction.pendingRebase);
    // Card 2478: the rebase came back as a card move (todo, no review wait); the second card is parked awaiting review.
    assert.equal(held.status, 'todo');
    f.hive.writeTasks([held, {
      ...held, status: 'blocked', review: { requestedAt: new Date().toISOString() }, id: 'card-other', assignee: otherAssignee, approveAction: secondHeld ? held.approveAction : undefined
    }]);
    git('-C', repos.wt, 'rebase', '-q', TARGET);
    const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');

    await f.workerDone(body, subject);

    assert.equal(f.head(), merges ? rebased : before);
    assert.equal(merges ? f.get().status === 'done' : f.get().status === 'todo', true, 'a parked card stays todo for its worker (card 2478)');
    assert.deepEqual(f.get().approveAction, merges ? undefined : held.approveAction);
    const other = f.hive.tasks().tasks.find((x) => x.id === 'card-other');
    assert.equal(isCardBlocked(other, [f.get(), other]), true);
    // Card 858: the bare review on card-other is rerouted to a Lime ask, which rewrites only approveAction.q.
    const { q: _askQ, ...otherAction } = other.approveAction ?? {};
    const { q: _heldQ, ...heldAction } = held.approveAction;
    assert.deepEqual(other.approveAction ? otherAction : undefined, secondHeld ? heldAction : undefined);
  });
}

test('a stored action without a head pin never merges', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: { head: undefined } });
  assert.deepEqual(f.answer('good'), { assignee: null, boss: true });
  await f.idle();
  assert.equal(f.head(), repos.base);
  assert.match(f.bossMail()[0].body, /head/);
});
