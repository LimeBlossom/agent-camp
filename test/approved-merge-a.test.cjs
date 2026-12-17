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
  const rows = fs.readFileSync(path.join(f.hive.root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(rows.some((r) => r.kind === 'approved-merge-rebase' && r.id === 'c'), 'the rebase is logged');
  assert.equal(f.bossMail().length, 1, 'the Boss hears it');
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
  const rows = fs.readFileSync(path.join(f.hive.root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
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
  const rows = fs.readFileSync(path.join(f.hive.root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(rows.some((r) => r.kind === 'approved-merge-rebase' && r.id === 'c'), 'the rebase is logged');
});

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

test('a done card whose branch was cherry-picked gets no rebase request', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { status: 'done' } });
  cherryPickLater(repos.repo, git('-C', repos.wt, 'rev-parse', 'HEAD'));
  commit(repos.repo, 'other.txt', 'target moved\n');

  f.answer('good');
  await f.idle();

  assert.equal(f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'a done card is never sent to rebase');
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

test('a pinned head that no longer matches the branch goes to the Boss', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: { head: repos.base } });
  assert.deepEqual(f.answer('good'), { assignee: null, boss: true });
  await f.idle();
  assert.equal(f.head(), repos.base);
  assert.match(f.bossMail()[0].body, /head|moved since/i);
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

test('a stored action without a head pin never merges', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: { head: undefined } });
  assert.deepEqual(f.answer('good'), { assignee: null, boss: true });
  await f.idle();
  assert.equal(f.head(), repos.base);
  assert.match(f.bossMail()[0].body, /head/);
});

// ── A rebase request the worker never answers ───────────────────────────────

