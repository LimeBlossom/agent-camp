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


// ── The answer classifier ────────────────────────────────────────────────────

test('every allowlist entry, whole, approves a merge ask, also with case, trailing . ! or emoji, and a curly apostrophe', () => {
  for (const a of APPROVE_ALLOWLIST) {
    for (const v of [a, a.toUpperCase(), `  ${a}. `, `${a}!`, `${a} 👍`, `${a}!! 🎉`, '`' + a + '`']) assert.equal(classifyApproveAnswer(v), 'approve', v);
  }
  assert.equal(classifyApproveAnswer('It\u2019s fine'), 'approve');
  assert.equal(classifyApproveAnswer('looks   good'), 'approve');
  assert.equal(APPROVE_ALLOWLIST.length, 16);
});

test('anything but a whole allowlist entry is not an approval: the send-back phrases, notes, questions and hyphens', () => {
  for (const a of [
    'Fine-tune the wording', 'OK-ish, make it bigger', "Don't merge this, why is it here? ok", 'Hold on, why? yes', 'Fine - ship it',
    'good but fix X', "It's fine, but look into that", 'It\u2019s fine, but look into that', 'Why did this come back for approval? It\'s fine, but look into that.',
    'good, why is it so slow? thanks', 'Why did this come back? Fine.', 'good (note)', 'merge, but waiting on CI', 'yes please', 'good-ish',
    'make it bigger', 'No', 'no', 'try again', 'change X', 'not yet', 'approve', 'merge', 'all good', 'that\'s fine', ''
  ]) assert.notEqual(classifyApproveAnswer(a), 'approve', a);
});

test('a hedged approve, a question or a negative goes to the Boss; a plain change goes to the worker', () => {
  for (const a of ['good but fix X', "It's fine, but look into that", 'good, why is it so slow? thanks', 'Why did this come back? Fine.', 'No', 'nope', "don't merge", 'hold on', 'ok, make it bigger', '']) {
    assert.equal(classifyApproveAnswer(a), 'ambiguous', a);
  }
  for (const a of ['make it bigger', 'try again', 'change X', 'Fine-tune the wording', 'OK-ish, make it bigger', 'Leave local']) {
    assert.equal(classifyApproveAnswer(a), 'change', a);
  }
});

test('shouldn\'t-merge, blocked and conditional notes after an approve word are not an approval', () => {
  for (const a of ["ok, shouldn't merge yet", 'merge, after the fix', 'good, blocked on CI', 'yes, we should not merge this', 'lgtm, once the CI is green', 'merge, after a fix', 'lgtm, after fixing X', 'good, once green',
    'merge, once the build is green', 'merge, after the tests pass', 'good, once the suite is green', 'merge, when CI passes', 'merge, if CI is green', 'merge, as soon as CI is green',
    'merge, unless the review finds something', 'merge, provided the suite is green', 'ok, but only after the review', 'merge, after the review']) {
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

test('ask_lime refuses an action that pushes, is not a merge, or misses a field', () => {
  const ok = { type: 'merge', repo: '/r/main', worktree: '/s/w1/wt', branch: BRANCH, target: TARGET };
  for (const [bad, why] of [
    [{ ...ok, push: true }, /push/i],
    [{ ...ok, type: 'rebase' }, /merge/i],
    [{ ...ok, target: '' }, /target/i],
    [{ ...ok, repo: 'relative/repo' }, /absolute/i],
    [{ ...ok, head: 'not a sha' }, /head/i],
    [{ ...ok, head: 'fedcba9876' }, /tip/i]
  ]) {
    const { r, written } = ask(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(r.error, why);
    assert.equal(written.length, 0, 'nothing written on refusal');
  }
  const { r, written } = ask(ok, () => null);
  assert.equal(r.ok, false, 'no pin, no action');
  assert.match(r.error, /tip/i);
  assert.equal(written.length, 0);
});

// ── task-patch binds the action to its question ─────────────────────────────

test('the Boss patch binds approveAction to the question it came with; workers and orphan actions are refused', () => {
  const tasks = [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', dependsOn: [] }];
  const action = { type: 'merge', repo: '/r/main', worktree: '/s/w1/wt', branch: BRANCH, target: TARGET, head: TIP };
  const now = '2026-11-12T19:00:00Z';
  const boss = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now, body: { id: 'c', humanQAAppend: { q: Q }, approveAction: action } });
  assert.equal(boss.ok, true, boss.reason);
  assert.deepEqual(boss.patch.approveAction, { ...action, q: Q, askedAt: now, tokensAtAsk: null });
  const orphan = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now, body: { id: 'c', approveAction: action } });
  assert.equal(orphan.ok, false);
  assert.match(orphan.reason, /humanQAAppend/);
  const { head, ...unpinned } = action;
  const loose = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now, body: { id: 'c', humanQAAppend: { q: Q }, approveAction: unpinned } });
  assert.equal(loose.ok, false, 'an action without a head pin is refused');
  assert.match(loose.reason, /head/);
  const pushy = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now, body: { id: 'c', humanQAAppend: { q: Q }, approveAction: { ...action, push: true } } });
  assert.equal(pushy.ok, false);
  const worker = planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, tasks, now, body: { id: 'c', humanQAAppend: { q: Q }, approveAction: action } });
  assert.equal(worker.ok, false);
  const clear = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now, body: { id: 'c', approveAction: null } });
  assert.equal(clear.ok, true, clear.reason);
  assert.ok('approveAction' in clear.patch && clear.patch.approveAction === undefined, 'null clears the action');
});

test('the Boss can close a card whose pending merge ask is already merged; the ask is dismissed', () => {
  const action = { type: 'merge', repo: '/r/main', worktree: '/s/w1/wt', branch: BRANCH, target: TARGET, head: TIP, q: Q, askedAt: '2026-12-05T04:00:00Z' };
  const card = { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', dependsOn: [], approveAction: action, humanQA: [{ q: Q, askedAt: action.askedAt }] };
  const now = '2026-12-05T05:00:00Z';
  const merged = () => TIP;
  const close = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [card], now, headOnBranch: merged, body: { id: 'c', status: 'done', tokens: TOKENS_FIELD } });
  assert.equal(close.ok, true, close.reason);
  assert.equal(close.patch.approveAction, undefined, 'the stale action is cleared');
  assert.equal(close.patch.humanQA[0].dismissedAt, now, 'the stale merge question is dismissed');
  const held = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [card], now, headOnBranch: () => null, body: { id: 'c', status: 'done', tokens: TOKENS_FIELD } });
  assert.equal(held.ok, true, held.reason);
  assert.ok(!('approveAction' in held.patch), 'an unmerged head: the patch leaves its ask alone');
  assert.equal(held.patch.humanQA, undefined, 'and its question stays open');
});

// ── Approve: the harness merges ─────────────────────────────────────────────

test('end to end: ask_lime with on_approve, Lime answers good, the harness fast-forwards, pushes the target and closes the card', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { status: 'doing', humanQA: [], approvalRequired: true } });
  const outboxDir = path.join(f.home, 'hive', 'agents', 'god-1', 'outbox');
  const r = askLime({
    hiveRoot: path.join(f.home, 'hive'), agentId: 'god-1', cardId: 'c', kind: 'decision', questionMd: Q, outboxDir,
    onApprove: { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET }
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.warning, undefined);
  await f.hive.routeSettled();
  const asked = f.get();
  assert.equal(isCardBlocked(asked, [asked]), true);
  assert.equal(asked.approveAction.q, r.formattedQuestion);
  const branchHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  assert.equal(asked.approveAction.head, branchHead, 'ask_lime pinned the tip it asked about');

  assert.deepEqual(f.answer('good', r.formattedQuestion), { assignee: 'w1', boss: false });
  await f.idle();
  assert.equal(f.head(), branchHead, 'target fast-forwarded to the branch tip');
  assert.equal(repos.remoteHead(), branchHead, 'the target was pushed to its upstream');
  const card = f.get();
  assert.equal(card.status, 'done');
  assert.match(card.result, /pushed/i);
  assert.doesNotMatch(card.result, /nothing pushed/i);
  assert.ok(card.result.includes(branchHead.slice(0, 8)), 'result names the merged sha');
  assert.ok(card.result.endsWith(`\n${TOKEN_REVIEW}`), 'the closing patch carries the review');
  assert.equal(card.approveAction, undefined, 'the action is spent');
  assert.equal(f.hive.inbox('w1').length, 0, 'the closed card needs nothing from the worker: no mail');
  assert.equal(f.bossMail().length, 0, 'the Boss is not pulled in');
  assert.ok(fs.existsSync(repos.wt), 'cleanup is off by default: the worktree stays');
  assert.ok(f.hive.logTail(50).some((e) => e.kind === 'approved-merge' && e.id === 'c'));
});

test('ask_lime warns on a plain decision after the harness records an auto-merge', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { notes: 'worker done\nmerged 1234abcd into lime/local' } });
  const r = askLime({
    hiveRoot: path.join(f.home, 'hive'), agentId: 'boss', cardId: 'c', kind: 'decision', questionMd: Q,
    answers: 'yes_no', writeFileFn: () => {}
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.warning, 'already merged: this ask is post-hoc');
});

test('target moved, the worker is archived, several free workers and none live: the first free worker in registry order takes the card', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: [] });
  await f.hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: f.home });
  await f.hive.ensureAgent({ id: 'w3', name: 'Worker3', provider: 'claude', cwd: f.home });
  f.hive.setArchived('w1', true, { caller: 'card-close', reason: 'test fixture' });
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w2');
  assert.equal(f.get().status, 'todo');
});

// Card 2178: a busy owner is never waited on. A clean pick lands without it; a conflict goes to a free worker.
const busyOn = (f, agentId) => f.hive.writeTasks([...f.hive.tasks().tasks, {
  id: 'other', title: 'Other', assignee: agentId, status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-11-12T00:00:00Z'
}]);

test('owner busy on another card and no worker is idle: the rebase stays on the owner for when it frees', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { live: ['w1'] });
  busyOn(f, 'w1');
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().assignee, 'w1');
  assert.equal(f.get().status, 'todo');
  assert.ok(f.get().approveAction.pendingRebase);
  assert.deepEqual(f.fresh, [], 'a busy owner is not restarted');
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

test('a conflicted rebase handed to a worker that is not live: one Boss mail with the conflict and the not-live start', async (t) => {
  const f = await conflictedRebase(t, false);
  assert.equal(f.get().assignee, 'w2');
  const mail = f.bossMail();
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /could not land w1\/feature on lime\/local: .*conflict/);
  assert.match(mail[0].body, /w2 was asked to rebase but is not live, so it starts only when it next wakes/);
  assert.deepEqual(f.fresh, [], 'a worker that is not live is not started');
});

test('a conflicted rebase handed to a live worker: the Boss mail carries the conflict and never says not live', async (t) => {
  const f = await conflictedRebase(t, true);
  assert.equal(f.get().assignee, 'w2');
  const mail = f.bossMail();
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /could not land w1\/feature on lime\/local: .*conflict/);
  assert.doesNotMatch(mail[0].body, /not live/i);
  assert.deepEqual(f.fresh, [['w2', 'c']], 'the live pick starts fresh');
});

const conflictMoved = (repos) => {
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
};

test('target moved, the pick conflicts, the worker is OFF or on hold and nobody is free: the Boss hears it, never silence', async (t) => {
  for (const how of ['off', 'hold']) {
    const repos = makeRepos(t);
    const f = await floor(t, repos);
    if (how === 'off') f.hive.setAgentOff((id) => id === 'w1'); else f.hive.setAgentHold('w1', true);
    conflictMoved(repos);

    f.answer('good');
    await f.idle();
    assert.equal(f.bossMail().length, 1, how);
    assert.match(f.bossMail()[0].body, /unavailable|no free/i, how);
    assert.match(f.get().notes, /did not merge|unavailable/i, how);
  }
});

test('a dirty target repo holds the approval as a target-repo infra failure; nothing merges and nobody is mailed (card 5370)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  put(repos.repo, 'base.txt', 'Lime is mid-edit\n');
  assert.deepEqual(f.answer('good'), { assignee: null, boss: false });
  await f.idle();
  assert.equal(f.head(), repos.base);
  assert.equal(f.get().status, 'blocked', 'the held card stays where it was, out of the pool');
  assert.equal(f.hive.inbox('w1').length, 0);
  assert.equal(f.bossMail().length, 0);
  assert.equal(f.get().approveAction?.infraHold?.cause, 'target-repo');
  assert.match(f.get().approveAction.infraHold.reason, /clean-tree/);
});

test('a commit landing on the branch after ask_lime pinned its tip goes to the Boss, not into the target', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { status: 'doing', humanQA: [] } });
  const r = askLime({
    hiveRoot: path.join(f.home, 'hive'), agentId: 'god-1', cardId: 'c', kind: 'decision', questionMd: Q,
    outboxDir: path.join(f.home, 'hive', 'agents', 'god-1', 'outbox'),
    onApprove: { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET }
  });
  assert.equal(r.ok, true, r.error);
  await f.hive.routeSettled();
  commit(repos.wt, 'src/unreviewed.txt', 'Lime never saw this\n');
  assert.deepEqual(f.answer('good', r.formattedQuestion), { assignee: null, boss: true });
  await f.idle();
  assert.equal(f.head(), repos.base, 'nothing merged');
  assert.match(f.bossMail()[0].body, /moved since/);
});
