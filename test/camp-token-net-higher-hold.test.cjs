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

const bossHoldMails = (hive) => hive.inbox('god').filter((m) => /^Net: higher token verdict holds/.test(m.subject));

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

test('through outbox: a worker patch with tokens.net higher mails the Boss once and holds the card', async (t) => {
  const { hive, post } = await hiveWith(t, makeRepos(t).deps, [camp()]);
  post('w-patch.json', { to: 'harness', act: 'task-patch', body: { id: 'camp-1', brief: 'b', tokens: T_HIGHER } });
  hive.routeOnce();
  assert.equal(hive.tasks().tasks[0].approvalRequired, true);
  assert.equal(bossHoldMails(hive).length, 1);
});
