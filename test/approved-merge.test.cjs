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
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { classifyApproveAnswer, approvedTestFiles, approveLeadNote, limeApprovalFor, limeApprovalCovers, approvalNewCommitsNote } = loadTs('src/main/approvedMerge.ts');
const { isCardBlocked } = loadTs('src/shared/waitingOn.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const Q = '**Merge the feature?**\n\nIt adds the feature.';
const TOKENS_FIELD = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const TOKEN_REVIEW = loadTs('src/shared/closeFields.ts').tokensReviewText(TOKENS_FIELD);
const PASS_TEST_FILE = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('passes', () => assert.equal(1, 1));\n";
const RED_TEST = "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('no other file', () => assert.equal(fs.existsSync('other.txt'), false));\n";
const TIP = '0123456789abcdef0123456789abcdef01234567';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
/** Cherry-pick `rev` onto the repo's HEAD with a committer date an hour on, so the copy never shares the
 *  original's sha (a same-second pick does, which hid the missing patch-id check on the approve path). */
const cherryPickLater = (repo, rev) => {
  const when = new Date(Date.now() + 3600e3).toISOString();
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, 'cherry-pick', rev],
    { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: when } });
  if (r.status !== 0) throw new Error(`cherry-pick failed: ${r.stderr || r.stdout}`);
};
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (dir, rel, text) => {
  put(dir, rel, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

/** Lime's main tree on lime/local with a pushed upstream, and a worker worktree inside
 *  the worker's own scratch folder carrying one commit. */
function makeRepos(t, { worker = 'w1', campSuite = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-merge-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const remote = path.join(tmp, 'remote.git');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, worker, 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  if (campSuite) stageCampSuite(repo);
  commit(repo, 'base.txt', 'base\n');
  git('init', '-q', '--bare', remote);
  git('-C', repo, 'remote', 'add', 'origin', remote);
  git('-C', repo, 'push', '-q', '-u', 'origin', TARGET);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  const remoteHead = () => git('--git-dir', remote, 'rev-parse', TARGET);
  return { tmp, repo, remote, scratch, wt, remoteHead, base: git('-C', repo, 'rev-parse', 'HEAD') };
}

async function floor(t, repos, { action = {}, card = {}, cleanup = false, rebaseTimeoutMs, live, camp = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') } });
  if (camp) hive.setFfMergeDeps({ repos: { Camp: repos.repo } });
  hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => cleanup, ...(rebaseTimeoutMs ? { rebaseTimeoutMs } : {}) });
  const fresh = [];
  if (live) {
    hive.setLiveAgentSource(() => live);
    hive.setFreshStartHook((agentId, cardId) => { fresh.push([agentId, cardId]); });
  }
  const approveAction = action === null ? undefined
    : { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: git('-C', repos.wt, 'rev-parse', 'HEAD'), q: Q, tokensAtAsk: card.tokens ?? TOKENS_FIELD, ...action };
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-11-12T00:00:00Z', brief: 'feature built on w1/feature', notes: 'worker done\nawaiting boss merge', result: TOKEN_REVIEW, tokens: TOKENS_FIELD,
    humanQA: [{ q: Q, askedAt: '2026-11-12T00:00:00Z' }],
    ...(approveAction ? { approveAction } : {}), ...card
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const answer = (a, q = Q) => {
    hive.writeTasks(hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
      ...x, humanQA: x.humanQA.map((e) => (e.q === q && !e.a ? { ...e, a, answeredAt: new Date().toISOString() } : e))
    }));
    return hive.routeHumanAnswer('c', q, a);
  };
  const workerDone = async (body, subject = 'c rebased') => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`),
      JSON.stringify({ to: 'boss', act: 'done', subject, body }));
    await hive.routeSettled();
  };
  const head = () => git('-C', repos.repo, 'rev-parse', 'HEAD');
  const bossMail = () => hive.inbox('god-1').filter((m) => m.from !== 'w1');
  const idle = () => hive.approvedRunsIdle();
  return { hive, home, get, answer, workerDone, head, bossMail, idle, fresh };
}

// ── The answer classifier ────────────────────────────────────────────────────

test('only a bare approve word approves; hedged or negative answers are ambiguous; the rest are change requests', () => {
  for (const a of ['good', 'Good!', '  good. ', 'approve', 'approved', 'lgtm', 'looks good', 'ship it', 'merge it', 'yes', '`good`']) {
    assert.equal(classifyApproveAnswer(a), 'approve', a);
  }
  for (const a of ['good but make it red', 'merge after the fix', 'no', 'not yet', 'not good', 'wait', 'hold off', 'merge?', "don't merge", '']) {
    assert.equal(classifyApproveAnswer(a), 'ambiguous', a);
  }
  for (const a of ['make the tail longer', 'use the warmer palette', 'ok make it red']) {
    assert.equal(classifyApproveAnswer(a), 'change', a);
  }
});

test('an approve word that leads the answer and is followed by a separator approves; the rest is Lime\'s note', () => {
  const note = "but I don't see any issue with the 30fps video. That's what I would expect from that situation.";
  assert.equal(classifyApproveAnswer(`Merge, ${note}`, true), 'approve');
  assert.equal(approveLeadNote(`Merge, ${note}`), note);
  assert.equal(classifyApproveAnswer('approved, also add a trail', true), 'approve');
  assert.equal(approveLeadNote('approved, also add a trail'), 'also add a trail');
  for (const a of ['merge, also add a pending-state badge', 'merge, fixes the blocked-tab bug', 'merge, the until-loop is fine']) assert.equal(classifyApproveAnswer(a, true), 'approve', a);
  assert.equal(classifyApproveAnswer('Yes, the left one', true), 'approve');
  assert.equal(approveLeadNote('merge it'), null, 'a bare approve has no note');
  assert.equal(approveLeadNote('merge, also fix the withhold and hold-up wording'), 'also fix the withhold and hold-up wording');
});

test('"good (note)" approves a merge ask but not a tokensAsk (card 3575)', () => {
  const a = 'good (Lime in chat 00:25 CST: "Bring Charmander back")';
  assert.equal(classifyApproveAnswer(a, true), 'approve');
  assert.equal(approveLeadNote(a), '(Lime in chat 00:25 CST: "Bring Charmander back")');
  assert.equal(classifyApproveAnswer(a), 'ambiguous', 'without leadNote a hedge stays for the Boss');
  assert.equal(classifyApproveAnswer('good (is it ready?)', true), 'ambiguous');
  assert.equal(classifyApproveAnswer('good (not yet)', true), 'ambiguous');
});

test('"No, but ..." and a question or a negation after the lead word stay non-approvals', () => {
  for (const a of ['No, but merge it anyway', 'merge, is the 30fps video ok?', 'merge, no, not yet', 'Merge, wait for the fix', 'good, hold on', 'merge, but waiting on CI', "good (Lime: don't merge yet)", 'merge, but hold it', 'merge, holding off', "merge, but we shouldn't merge yet", 'good, we cannot merge this', 'good, can’t ship it', 'merge, but blocked on CI', 'approved, pending review', 'merge, but not until Friday', 'merge, should not land']) {
    assert.equal(classifyApproveAnswer(a, true), 'ambiguous', a);
    assert.equal(approveLeadNote(a), null, a);
  }
});

test('a lead-note whose rest starts with "not yet" or "do not merge" is a hold, not an approve', () => {
  for (const a of ['merge, not yet', "good, don't merge", 'approved: do not merge yet', 'lgtm - not yet']) {
    assert.equal(classifyApproveAnswer(a, true), 'ambiguous', a);
    assert.equal(approveLeadNote(a), null, a);
  }
});

test('a hold that is not at the start of the lead-note is still a hold, and an unrelated "don\'t" still approves', () => {
  for (const a of ['merge, but not yet', "good, but don't merge this one", 'ok: fine but do not land it', 'approved, though do not ship it yet']) {
    assert.equal(classifyApproveAnswer(a, true), 'ambiguous', a);
    assert.equal(approveLeadNote(a), null, a);
  }
  // Controls: a note with a negation that is not a hold keeps the approval and its note.
  assert.equal(classifyApproveAnswer("good, I don't see any issue", true), 'approve');
  assert.equal(approveLeadNote("good, I don't see any issue"), "I don't see any issue");
});

test('a lead-note saying "not ready" or "stop" is a hold; a stop with its own object or "not a blocker" stays a note', () => {
  const holds = ["merge, it's not ready to ship", 'merge, stop', 'good, stop!', 'lgtm (stop)', 'merge: stop, the build is red',
    'approved, it isn’t ready', 'lgtm, the docs are not quite ready', 'merge, actually stop the merge', 'ship it - stop shipping this',
    "merge, it's not fully ready", 'merge, not completely ready', 'merge, not 100% ready', "merge, it wasn't ready", 'good, they weren’t ready',
    'merge, please stop', 'merge, stop it', 'merge, stop here', 'merge, never mind stop', 'lgtm, stop now', 'merge, stop that'];
  for (const a of holds) {
    assert.equal(classifyApproveAnswer(a, true), 'ambiguous', a);
    assert.equal(approveLeadNote(a), null, a);
  }
  for (const a of ['merge, also stop logging the token counts', "merge, it's not a blocker", 'good, ready to go', 'merge, the stopwatch test is flaky',
    'merge, I stopped the flaky test']) {
    assert.equal(classifyApproveAnswer(a, true), 'approve', a);
    assert.notEqual(approveLeadNote(a), null, a);
  }
});

test('a tokensAsk answer "Yes, but ..." is a change request, not an approve: the lead-word rule is merge asks only', () => {
  assert.equal(classifyApproveAnswer('Yes, but make it 120 characters'), 'change');
  assert.equal(classifyApproveAnswer('Yes, but make it 120 characters', true), 'approve');
  assert.equal(classifyApproveAnswer('Yes'), 'approve');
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
    assert.deepEqual(other.approveAction, secondHeld ? held.approveAction : undefined);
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

test('no done after a rebase request: the Boss hears once the wait runs out and the held merge is dropped', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: 40 });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  assert.ok(f.get().approveAction.pendingRebase.requestedAt, 'the request time is recorded');
  assert.equal(f.bossMail().length, 1, 'only the red-test hold so far');
  await sleep(200);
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
const DONE_IN_TIME_WAIT_MS = 5000;
test('a done before the wait runs out cancels the timeout', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: DONE_IN_TIME_WAIT_MS });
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
  await sleep(100);
  assert.equal(f.bossMail().length, 1, 'an overdue request escalates on resume');
  assert.match(f.bossMail()[0].body, /no done/i);
  assert.equal(f.get().approveAction, undefined);
});


test('a merge answer that leads with the approve word and carries a note merges, and the note goes to the Boss', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const note = "but I don't see any issue with the 30fps video. That's what I would expect from that situation.";
  assert.deepEqual(f.answer(`Merge, ${note}`), { assignee: 'w1', boss: true });
  await f.idle();
  assert.equal(f.head(), git('-C', repos.wt, 'rev-parse', 'HEAD'), 'the branch fast-forwarded into the target');
  assert.equal(f.get().status, 'done');
  await f.hive.routeSettled();
  const mail = f.bossMail();
  assert.equal(mail.length, 1);
  assert.ok(mail[0].body.includes(note), 'the note reaches the Boss');
});

// ── Pushing the landed target ───────────────────────────────────────────────
function rejectPush(repos) {
  fs.writeFileSync(path.join(repos.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "rejected by test hook" >&2\nexit 1\n', { mode: 0o755 });
}

function assertPushFailure(f, route, head) {
  const asks = f.get().humanQA.filter((item) => item.answers?.includes('Leave local'));
  assert.equal(asks.length, 1);
  assert.match(asks[0].q, /rejected by test hook/);
  assert.deepEqual(f.hive.logTail(100).filter((e) => e.kind === 'land-push').map(({ route, head, state }) => ({ route, head, state })), [
    { route, head, state: 'push-failed' }
  ]);
}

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
    await f.hive.campSuiteQueue;
    await f.hive.routeSettled();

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

  const started = Date.now();
  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  const returnedIn = Date.now() - started;
  assert.ok(returnedIn < 1000, `the answer returned in ${returnedIn} ms, while the 1.5 s test run is still going`);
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

test('target moved, the picked commits touch no test and the repo has none: the harness lands them without a rebase request', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  const moved = f.head();

  assert.deepEqual(f.answer('good'), { assignee: 'w1', boss: true });
  await f.idle();
  assert.notEqual(f.head(), moved, 'the approved commit was cherry-picked onto the moved target');
  assert.equal(git('-C', repos.repo, 'show', 'HEAD:src/feature.txt'), 'feature work');
  assert.equal(f.get().status, 'done');
  assert.equal(f.hive.inbox('w1').filter((m) => m.act === 'request' && /rebase/i.test(m.subject + ' ' + m.body)).length, 0, 'no rebase request when there is no test file to run');
  assert.equal(f.bossMail().length, 1, 'the Boss hears the landed merge');
});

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

test('cleanup on: a cherry-picked branch whose worktree is clean is removed by patch id; the branch ref is kept', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', PASS_TEST_FILE);
  const f = await floor(t, repos, { cleanup: true });
  commit(repos.repo, 'other.txt', 'someone else merged first\n');

  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done');
  assert.equal(fs.existsSync(repos.wt), false, 'the picked worktree was removed');
  assert.equal(git('-C', repos.repo, 'rev-parse', '--verify', '-q', 'refs/heads/' + BRANCH).length > 0, true, 'the branch ref is kept');
  assert.match(f.hive.inbox('w1').find((m) => /MERGED/.test(m.subject)).body, /removed your worktree/);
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
  await sleep(50);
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

test('blocking findings record limeApproval.findingFixFrom as the reviewed head, keeping the approval', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'blocking', blocking: ['null deref in feature.txt'] } }));
  f.answer('good');
  await f.idle();
  const approval = f.get().limeApproval;
  assert.ok(approval, 'the send-back keeps the recorded approval');
  assert.equal(approval.findingFixFrom, tip, 'findingFixFrom is the head the review blocked');
});

test('approved with a clean merge review: the head merges', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'clean' } });
  f.hive.setMergeReviewer(rv);
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(f.get().status, 'done');
  assert.equal(rv.calls.length, 0);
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

test('Lime-approved merge with a review that cannot run: held with a plain mail, retried, and lands once an engine runs it', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const status = { [tip]: { state: 'infra', reason: 'credit exhausted' } };
  const calls = [];
  f.hive.setMergeReviewer({
    reviewStatus: (_r, head) => status[head] || { state: 'none' },
    reviewBranch: async (o) => { calls.push(o.head); return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
  });
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'held, not merged');
  assert.notEqual(f.get().status, 'done');
  assert.ok(f.get().approveAction, 'the approval is kept');
  assert.match(mailText(f), /review could not run: credit exhausted/);
  assert.doesNotMatch(mailText(f), /review of .* failed/);
  f.hive.retryUnrunnableReviews();
  assert.equal(calls.length, 0, 'not before the retry interval');
  f.hive.retryUnrunnableReviews(Date.now() + 6 * 60 * 1000);
  await sleep(50); await f.idle();
  assert.equal(f.bossMail().length, 1, 'still held (engine still down): no second mail');
  status[tip] = { state: 'clean' };
  f.hive.retryUnrunnableReviews(Date.now() + 20 * 60 * 1000);
  await sleep(50); await f.idle();
  assert.deepEqual(calls, [tip, tip]);
  assert.equal(f.head(), tip, 'merged once the review could run');
  assert.equal(f.get().status, 'done');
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
  await sleep(100);
  await f.idle();
  assert.equal(rv.calls.length, 1, 'no second review for a head whose review left no record');
  assert.equal(f.head(), before, 'nothing merges');
  assert.equal(f.bossMail().length, 1, 'the waiting mail only');
  assert.match(mailText(f), /merge review/i);
  assert.equal(f.get().approveAction?.infraHold?.cause, 'review-service', 'the approval is kept for the scan to retry');
  assert.equal(rv.calls[0], tip);
});

test('a rebased head whose patch ids differ from the pinned head does not reuse the pinned review', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos);
  const pinnedHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [pinnedHead]: { state: 'clean' } });
  f.hive.setMergeReviewer(rv);
  commit(repos.repo, 'other.txt', 'target moved\n');
  f.answer('good');
  await f.idle();
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  commit(repos.wt, 'extra.txt', 'changed during the rebase\n');
  const rebased = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const before = f.head();
  f.workerDone('c rebased: branch ' + BRANCH + '. tests: 5/5 pass');
  await f.idle();
  assert.equal(f.head(), before, 'different patch ids: the pinned review does not cover the new tip');
  assert.deepEqual(rv.calls, [rebased], 'the new tip gets its own review');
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

test('Lime approving a legacy hold (approvalRequired, no approvalHeldAt) stamps the hold at her answer, so it is hers to lift', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { card: { approvalRequired: true } });
  assert.equal(f.get().approvalHeldAt, undefined, 'a legacy hold carries no stamp');
  f.answer('good');
  await f.idle();
  const card = f.get();
  assert.equal(card.approvalHeldAt, card.limeApproval.answeredAt, 'the legacy hold is stamped at the answer time');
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

test('dropping the held merge on the rebase timeout keeps the recorded approval', async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/feature.test.cjs', RED_TEST);
  const f = await floor(t, repos, { rebaseTimeoutMs: 40 });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  const recorded = f.get().limeApproval;
  assert.ok(recorded, 'recorded when Lime answered');
  await sleep(200);
  assert.equal(f.get().approveAction, undefined, 'the held merge is dropped');
  assert.deepEqual(f.get().limeApproval, recorded, 'the approval is not');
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
  await sleep(50);
  await f.idle();
  assert.equal(f.get().status, 'todo', 'the card went back to the worker');
  assert.equal(f.bossMail().length, 1, 'the send-back does not mail the same answer again');
});

test('one answer mails the Boss once: review wait, then a conflicting target asks the worker to rebase', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  f.answer('good');
  assert.equal(f.bossMail().length, 1);
  commit(repos.repo, 'src/feature.txt', 'a different feature\n');
  commit(repos.repo, 'other.txt', 'someone else merged first\n');
  rv.status[tip] = { state: 'clean' };
  rv.release();
  await sleep(50);
  await f.idle();
  assert.ok(f.get().approveAction.pendingRebase, 'the rebase was requested');
  assert.equal(f.bossMail().length, 1, 'the rebase request does not mail the same answer again');
});


// ── Merge review states that are neither clean nor blocking ──────────────────

test('approved with a failed merge review: nothing merges, the approval is held as a review-service failure, no mail, no re-run (card 5370)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'failed' } });
  f.hive.setMergeReviewer(rv);
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before, 'a failed review keeps the head out of the target');
  assert.notEqual(f.get().status, 'done');
  assert.equal(f.bossMail().length, 0, 'no exception mail, no waiting mail');
  assert.equal(f.get().approveAction?.infraHold?.cause, 'review-service');
  assert.match(f.get().approveAction.infraHold.reason, /merge review of .* failed/);
  assert.equal(rv.calls.length, 0, 'a failed review is not started again inline');
});

test('approved with the merge review unavailable: the merge lands without waiting', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const rv = fakeReviewer({ [tip]: { state: 'unavailable' } });
  f.hive.setMergeReviewer(rv);
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip, 'no review to wait for, so the approved head lands');
  assert.equal(f.get().status, 'done');
  assert.equal(rv.calls.length, 0, 'no review is started');
});

test('approvalNewCommitsNote names only the commits past what Lime approved, and is empty when nothing is new', (t) => {
  const repos = makeRepos(t);
  const rev = `refs/heads/${BRANCH}`;
  const approved = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const card = { limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head: approved }, '2026-12-07T00:24:08Z') };
  assert.equal(approvalNewCommitsNote(card, repos.repo, TARGET, rev), '', 'nothing new past the approved head');
  commit(repos.wt, 'later.txt', 'a later fix\n');
  const note = approvalNewCommitsNote(card, repos.repo, TARGET, rev);
  assert.match(note, /Lime already approved the rest of this branch; ask her only about the new commit: /);
  assert.equal(note.includes(approved.slice(0, 7)), false, 'the approved commit is not listed');
  const later = git('-C', repos.wt, 'rev-parse', 'HEAD');
  assert.ok(note.includes(later.slice(0, 7)), 'the new commit is listed');
  assert.equal(note.includes(repos.base.slice(0, 7)), false, 'the base commit is not listed');
  assert.equal(approvalNewCommitsNote({}, repos.repo, TARGET, rev), '', 'no approval, no note');
});


// ── Card 3961: the carried approval is recorded when a later head lands ──────

const carriedRows = async (f) => {
  await f.hive.flushWrites();
  return fs.readFileSync(path.join(f.hive.root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'lime-approval-carried');
};

test('an auto-merge that lands a head past the one Lime approved logs lime-approval-carried and notes the card', async (t) => {
  const repos = makeRepos(t);
  const approved = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await floor(t, repos, { action: null, card: { limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head: approved, branch: BRANCH }, '2026-12-07T00:24:08Z') } });
  commit(repos.wt, 'later.txt', 'a later fix\n');
  const later = git('-C', repos.wt, 'rev-parse', 'HEAD');
  f.hive.recordAutoMergeSuccess('w1', 'god-1', { repo: repos.repo, branch: BRANCH, head: later, target: TARGET, testLine: 'ok', cardId: 'c' });
  const rows = await carriedRows(f);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'c');
  assert.equal(rows[0].approvedHead, approved);
  assert.equal(rows[0].head, later);
  assert.equal(rows[0].branch, BRANCH);
  assert.equal(rows[0].target, TARGET);
  const notes = String(f.get().notes);
  assert.ok(notes.includes(`merged ${later.slice(0, 8)} on Lime's approval of ${approved.slice(0, 8)}, carried to the later head`), notes);
});

test('an auto-merge of exactly the approved head writes no carried-approval row or note', async (t) => {
  const repos = makeRepos(t);
  const approved = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await floor(t, repos, { action: null, card: { limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head: approved, branch: BRANCH }, '2026-12-07T00:24:08Z') } });
  f.hive.recordAutoMergeSuccess('w1', 'god-1', { repo: repos.repo, branch: BRANCH, head: approved, target: TARGET, testLine: 'ok', cardId: 'c' });
  assert.equal((await carriedRows(f)).length, 0);
  assert.equal(String(f.get().notes).includes('carried to the later head'), false);
});

test('an auto-merge on a card Lime never approved writes no carried-approval row', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null });
  f.hive.recordAutoMergeSuccess('w1', 'god-1', { repo: repos.repo, branch: BRANCH, head: git('-C', repos.wt, 'rev-parse', 'HEAD'), target: TARGET, testLine: 'ok', cardId: 'c' });
  assert.equal((await carriedRows(f)).length, 0);
});
