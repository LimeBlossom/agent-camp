'use strict';

// A PokeCamp card whose own Token cost says "net: higher" needs Lime's approval before
// auto-merge (Lime 11-30). Same hold path as approvalRequired; the Boss is mailed once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { reviewGateReason, APPROVAL_PENDING, handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { planTaskMessage, netHigherVerdict } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function makeRepos(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-net-higher-'));
  t.after(() => rmTree(tmp));
  const mainRepo = path.join(tmp, 'main-repo');
  const wt = path.join(tmp, 'worktree');
  git('init', '-q', '-b', 'lime/local', mainRepo);
  commit(mainRepo, 'base.txt', 'base');
  git('-C', mainRepo, 'worktree', 'add', '-q', '-b', 'worker/feature-1', wt, 'lime/local');
  commit(wt, 'tests/red.txt', 'failing tests');
  return { mainRepo, wt, deps: { repos: { GT: mainRepo, HoHo: mainRepo, Camp: mainRepo } } };
}

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const T_HIGHER = { net: 'higher', adds: 'one SDK wake per run', removes: 'nothing', payer: 'worker', reason: 'extra wake outweighs the saved stall' };
const APPROVED = { approvalRequired: false, netHigherHeld: true };
const T_SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change in wakes' };

const camp = (over) => ({ id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', brief: 'b', ...over });
const done = (body, subject = 'camp-1 done') => ({ act: 'done', to: 'boss', subject, body });
const head = (repo) => git('-C', repo, 'rev-parse', 'HEAD');

async function hiveWith(t, deps, tasks, bossId = 'god') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-net-higher-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: bossId, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps(deps);
  hive.writeTasks(tasks);
  const post = (name, msg, sender = 'w1') => fs.writeFileSync(path.join(home, 'hive', 'agents', sender, 'outbox', name), JSON.stringify(msg));
  return { hive, post };
}

const bossHoldMails = (hive) => hive.inbox('god').filter((m) => m.bossKind === 'approval-hold');

// Typed tokens field (Lime 2026-12-05): the holds read card.tokens / the patch's tokens, never text.

const worker = (card, body) => planTaskMessage({ act: 'task-patch', body: { id: 'camp-1', brief: 'b', ...body }, sender: 'w1', isBoss: false, tasks: [card], now: 'n' });

test('a worker awaiting-merge patch whose tokens.net is higher sets approvalRequired', () => {
  const plan = worker(camp(), { tokens: T_HIGHER });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.approvalRequired, true);
  assert.equal(plan.patch.netHigherHeld, true);
});

test('tokens.net same or lower leaves approvalRequired unset', () => {
  for (const t of [T_SAME, { ...T_SAME, net: 'lower' }]) {
    const plan = worker(camp(), { tokens: t });
    assert.equal(plan.ok, true, plan.reason);
    assert.notEqual(plan.patch.approvalRequired, true);
  }
});

test('a Tokens line saying net: higher in notes no longer holds anything', () => {
  const plan = worker(camp(), { notesAppend: 'Tokens: one extra wake; net: higher' });
  assert.equal(plan.ok, true, plan.reason);
  assert.notEqual(plan.patch.approvalRequired, true);
  assert.equal(netHigherVerdict('Tokens: net: higher'), false);
});

test('a PokeCamp card whose tokens.net is higher is held by the review gate; the done text does not matter', () => {
  const c = camp({ status: 'blocked', tokens: T_HIGHER });
  assert.equal(reviewGateReason(c, 'camp-1 done. Branch worker/feature-1', {}, 'w1'), APPROVAL_PENDING);
  const quoted = camp({ status: 'blocked', tokens: T_SAME });
  assert.equal(reviewGateReason(quoted, `camp-1 done.\nTokens: net: higher\n${GREEN}`, {}, 'w1'), null);
});

test('net higher on a non-PokeCamp card is not held by this rule', () => {
  assert.equal(reviewGateReason(camp({ project: 'WWR', status: 'blocked', tokens: T_HIGHER }), 'wwr-1 done.', {}, 'w1'), null);
});

test('a Boss close of an approved net higher card goes through with tokens.limeApproval or the cleared hold', () => {
  const APPROVED_CARD = camp({ status: 'blocked', ...APPROVED, tokens: T_HIGHER });
  const plan = planTaskMessage({ act: 'task-patch', body: { id: 'camp-1', status: 'done' }, sender: 'god', isBoss: true, tasks: [APPROVED_CARD], now: 'n' });
  assert.equal(plan.ok, true, plan.reason);
  assert.notEqual(plan.patch.approvalRequired, true);
});

test('a worker patch on an approved net higher card does not set approvalRequired again', () => {
  const plan = worker(camp({ ...APPROVED, tokens: T_HIGHER }), { tokens: T_HIGHER });
  assert.equal(plan.ok, true, plan.reason);
  assert.notEqual(plan.patch.approvalRequired, true);
});

test('a worker done on an approved net higher card is not held by the review gate', () => {
  assert.equal(reviewGateReason(camp({ status: 'blocked', ...APPROVED, tokens: T_HIGHER }), 'camp-1 done. Branch worker/feature-1', {}, 'w1'), null);
});

test('through outbox: a worker patch with tokens.net higher holds the card and mails nothing until its done', async (t) => {
  const { hive, post } = await hiveWith(t, makeRepos(t).deps, [camp()]);
  post('w-patch.json', { to: 'harness', act: 'task-patch', body: { id: 'camp-1', brief: 'b', tokens: T_HIGHER } });
  hive.routeOnce();
  assert.equal(hive.tasks().tasks[0].approvalRequired, true);
  assert.equal(bossHoldMails(hive).length, 0);
});

// The Boss's mail names where the work is: a tree of the worker's, or no Worktree line. Never the repo's own tree.
const heldMail = async (t, repos, text) => {
  const { hive, post } = await hiveWith(t, repos.deps, [camp({ tokens: T_HIGHER, branch: 'worker/feature-1', steps: [{ title: 'work', kind: 'code' }] })]);
  post('done.json', done(`${text}\n${GREEN}`));
  await hive.routeSettled();
  const mails = bossHoldMails(hive);
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /Branch: worker\/feature-1/);
  return mails[0].body;
};
const worktreeLines = (body) => body.split('\n').filter((l) => l.startsWith('Worktree:'));

test('a done from a linked worktree, with no testsReady or reviewPassed, names that worktree', async (t) => {
  const repos = makeRepos(t);
  const body = await heldMail(t, repos, 'camp-1 done. Branch worker/feature-1');
  assert.deepEqual(worktreeLines(body), [`Worktree: ${fs.realpathSync(repos.wt)}`]);
});

test('a done from a separate clone names the clone its text gives', async (t) => {
  const repos = makeRepos(t);
  git('-C', repos.mainRepo, 'worktree', 'remove', '--force', repos.wt);
  const clone = path.join(path.dirname(repos.mainRepo), 'clone');
  git('clone', '-q', '-b', 'worker/feature-1', repos.mainRepo, clone);
  const body = await heldMail(t, repos, `camp-1 done. Branch worker/feature-1 in ${clone}.`);
  assert.deepEqual(worktreeLines(body), [`Worktree: ${clone}`]);
});

test('a done whose branch no tree holds gives no Worktree line', async (t) => {
  const repos = makeRepos(t);
  git('-C', repos.mainRepo, 'worktree', 'remove', '--force', repos.wt);
  const body = await heldMail(t, repos, `camp-1 done. Branch worker/feature-1, repo ${repos.mainRepo}`);
  assert.deepEqual(worktreeLines(body), []);
});

test('a branch checked out in the repo itself is not called the worktree', async (t) => {
  const repos = makeRepos(t);
  git('-C', repos.mainRepo, 'worktree', 'remove', '--force', repos.wt);
  git('-C', repos.mainRepo, 'checkout', '-q', 'worker/feature-1');
  const body = await heldMail(t, repos, `camp-1 done. Branch worker/feature-1, repo ${repos.mainRepo}`);
  assert.deepEqual(worktreeLines(body), []);
});

test('a hand-off with no done, on a branch no tree holds, stays a branch hold and names no Worktree', async (t) => {
  const repos = makeRepos(t);
  git('-C', repos.mainRepo, 'worktree', 'remove', '--force', repos.wt);
  const { hive } = await hiveWith(t, repos.deps, [camp({ status: 'todo', approvalRequired: true, branch: 'worker/feature-1', review: { requestedAt: '2026-12-24T12:00:00.000Z' } })]);
  hive.routeReviewWait('camp-1', { cause: 'net-higher-hold', reason: 'net-higher tokens' });
  const [mail] = bossHoldMails(hive);
  assert.match(mail.body, /Branch: worker\/feature-1/);
  assert.deepEqual(worktreeLines(mail.body), []);
  assert.doesNotMatch(mail.body, /there is no branch/);
});

// A held card that names only its branch (no reviewPassed, testsReady or approveAction) is a merge on every way in.
const AT = '2026-12-24T12:00:00.000Z';
const REVIEWER_ASK = { q: '**T: send it to a reviewer?**\n\nWhy it needs you: no reviewer.', askedAt: AT, askedBy: 'harness', answers: ['good', 'no'] };
const HELD = { at: AT, reason: "the card needs Lime's approval" };
const WAYS_IN = {
  'the Camp-start recheck': { card: { humanQA: [REVIEWER_ASK] }, run: (hive) => hive.recheckOpenMergeAsks() },
  'the start sweep': { card: { bossTriage: HELD }, run: (hive) => hive.sweepBossHolds() },
  'a review wait': { card: { review: { requestedAt: AT } }, run: (hive) => hive.routeReviewWait('camp-1', { cause: 'net-higher-hold', reason: 'net-higher tokens' }) }
};

for (const [name, way] of Object.entries(WAYS_IN)) {
  test(`${name} mails a card that only names its branch as a merge`, async (t) => {
    const repos = makeRepos(t);
    const { hive } = await hiveWith(t, repos.deps, [camp({ status: 'todo', approvalRequired: true, branch: 'worker/feature-1', ...way.card })]);
    way.run(hive);
    hive.sweepBossHolds();
    const mails = bossHoldMails(hive);
    assert.equal(mails.length, 1);
    for (const part of ['Branch: worker/feature-1', head(repos.wt), 'lime/local']) assert.ok(mails[0].body.includes(part), `mail names ${part}`);
    assert.doesNotMatch(mails[0].body, /there is no branch/);
    assert.deepEqual(worktreeLines(mails[0].body), [`Worktree: ${fs.realpathSync(repos.wt)}`]);
  });

  test(`${name} mails a card whose branch holds nothing new as a document`, async (t) => {
    const repos = makeRepos(t);
    git('-C', repos.mainRepo, 'branch', 'worker/empty', 'lime/local');
    const { hive } = await hiveWith(t, repos.deps, [camp({ status: 'todo', approvalRequired: true, branch: 'worker/empty', ...way.card })]);
    way.run(hive);
    const mails = bossHoldMails(hive);
    assert.equal(mails.length, 1);
    assert.doesNotMatch(mails[0].body, /Branch:|merge/i);
  });
}
