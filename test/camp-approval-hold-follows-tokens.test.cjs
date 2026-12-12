'use strict';

// Task 2117: a net-higher approval hold follows the card's current tokens.net, and the merge tools
// refuse a card whose approval is still pending.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { mergeBranch, handleCampMcpCall } = loadTs('src/main/campTools.ts');

const T_HIGHER = { net: 'higher', adds: 'a', removes: 'b', payer: 'worker', reason: 'r' };
const T_LOWER = { net: 'lower', adds: 'a', removes: 'b', payer: 'worker', reason: 'r' };
const camp = (over) => ({ id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', brief: 'b', ...over });
const worker = (card, body) => planTaskMessage({ act: 'task-patch', body: { id: 'camp-1', brief: 'b', ...body }, sender: 'w1', isBoss: false, tasks: [card], now: 'n' });

test('a later net lower clears a net-higher hold the harness set', () => {
  const plan = worker(camp({ approvalRequired: true, netHigherHeld: true, tokens: T_HIGHER }), { tokens: T_LOWER });
  assert.equal(plan.ok, true, plan.reason);
  assert.ok('approvalRequired' in plan.patch, 'the patch clears the hold');
  assert.notEqual(plan.patch.approvalRequired, true);
  assert.ok('netHigherHeld' in plan.patch && plan.patch.netHigherHeld !== true, 'and the marker, so a later net higher re-holds');
});

test('a later net higher keeps the hold', () => {
  const card = camp({ approvalRequired: true, netHigherHeld: true, tokens: T_HIGHER });
  const plan = worker(card, { tokens: T_HIGHER });
  assert.equal(plan.ok, true, plan.reason);
  const after = { ...card, ...plan.patch };
  assert.strictEqual(after.approvalRequired, true);
  assert.strictEqual(after.netHigherHeld, true);
});

test('a net lower patch keeps the hold while a token ask is open (tokensAsk)', () => {
  const card = camp({ approvalRequired: true, netHigherHeld: true, tokens: T_HIGHER,
    humanQA: [{ q: 'Approve the net higher merge?', askedAt: 't0', askedBy: 'w1', tokensAsk: true }] });
  const plan = worker(card, { tokens: T_LOWER });
  assert.equal(plan.ok, true, plan.reason);
  const after = { ...card, ...plan.patch };
  assert.strictEqual(after.approvalRequired, true);
  assert.strictEqual(after.netHigherHeld, true);
});

test('a net lower patch keeps the hold while an on_approve ask is open', () => {
  const card = camp({ approvalRequired: true, netHigherHeld: true, tokens: T_HIGHER,
    humanQA: [{ q: 'Merge it?', askedAt: 't0', askedBy: 'w1' }],
    approveAction: { type: 'merge', q: 'Merge it?', repo: '/r', worktree: '/w', branch: 'feat', target: 'main', head: 'abc', askedAt: 't0' } });
  const plan = worker(card, { tokens: T_LOWER });
  assert.equal(plan.ok, true, plan.reason);
  const after = { ...card, ...plan.patch };
  assert.strictEqual(after.approvalRequired, true);
  assert.strictEqual(after.netHigherHeld, true);
});

test('a net lower patch clears the hold once the token ask is answered', () => {
  const card = camp({ approvalRequired: true, netHigherHeld: true, tokens: T_HIGHER,
    humanQA: [{ q: 'Approve the net higher merge?', askedAt: 't0', askedBy: 'w1', tokensAsk: true, a: 'no', answeredAt: 't1' }] });
  const plan = worker(card, { tokens: T_LOWER });
  assert.equal(plan.ok, true, plan.reason);
  const after = { ...card, ...plan.patch };
  assert.notStrictEqual(after.approvalRequired, true);
});

test('a hold that is not the net-higher one survives a net lower patch', () => {
  const plan = worker(camp({ approvalRequired: true, tokens: T_HIGHER }), { tokens: T_LOWER });
  assert.equal(plan.ok, true, plan.reason);
  assert.ok(!('approvalRequired' in plan.patch), 'a Boss-set hold is not the worker\'s to clear');
});

test('Lime already answered (hold cleared): a net lower patch changes nothing', () => {
  const card = camp({ approvalRequired: false, netHigherHeld: true, tokens: T_HIGHER });
  const plan = worker(card, { tokens: T_LOWER });
  assert.equal(plan.ok, true, plan.reason);
  const after = { ...card, ...plan.patch };
  assert.strictEqual(after.approvalRequired, false);
  assert.strictEqual(after.netHigherHeld, true);
});

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approval-merge-'));
  t.after(() => rmTree(tmp));
  const g = (...a) => spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', ...a], { encoding: 'utf8' });
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt');
  g('init', '-q', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base');
  g('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  fs.writeFileSync(path.join(wt, 'b.txt'), 'b');
  g('-C', wt, 'add', '.'); g('-C', wt, 'commit', '-qm', 'feat');
  const hiveRoot = path.join(tmp, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  const ledger = (card) => fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card] }));
  return { repo, wt, hiveRoot, ledger };
}

test('merge with cardId refuses a card whose approval is pending, even at net lower, and names the ask', (t) => {
  const s = setup(t);
  s.ledger(camp({ approvalRequired: true, tokens: T_LOWER }));
  const before = spawnSync('git', ['-C', s.repo, 'rev-parse', 'main'], { encoding: 'utf8' }).stdout;
  const r = mergeBranch({ repo: s.repo, worktree: s.wt, branch: 'feat', target: 'main', cardId: 'camp-1', hiveRoot: s.hiveRoot });
  assert.equal(r.ok, false);
  assert.match(r.error, /approval pending/);
  assert.match(r.error, /ask_lime/);
  assert.equal(spawnSync('git', ['-C', s.repo, 'rev-parse', 'main'], { encoding: 'utf8' }).stdout, before, 'nothing merged');
});

test('merge with cardId goes through once the hold is cleared', (t) => {
  const s = setup(t);
  s.ledger(camp({ approvalRequired: false, tokens: T_LOWER }));
  const r = mergeBranch({ repo: s.repo, worktree: s.wt, branch: 'feat', target: 'main', cardId: 'camp-1', hiveRoot: s.hiveRoot });
  assert.equal(r.ok, true, r.error);
});

test('merge_preflight with cardId refuses a card whose approval is pending', (t) => {
  const s = setup(t);
  s.ledger(camp({ approvalRequired: true, tokens: T_LOWER }));
  const res = handleCampMcpCall('merge_preflight', { repo: s.repo, worktree: s.wt, branch: 'feat', target: 'main', cardId: 'camp-1', skipTests: true }, { hiveRoot: s.hiveRoot, agentId: 'god' });
  const out = JSON.parse(res.content[0].text);
  assert.equal(res.isError, true);
  assert.match(JSON.stringify(out), /approval pending/);
  assert.match(JSON.stringify(out), /ask_lime/);
});

// ─── card 2190: merge_preflight honours the recorded Lime approval only for what she approved ───

const { limeApprovalFor } = loadTs('src/main/approvedMerge.ts');
const preflight = (s) => {
  const res = handleCampMcpCall('merge_preflight', { repo: s.repo, worktree: s.wt, branch: 'feat', target: 'main', cardId: 'camp-1', skipTests: true }, { hiveRoot: s.hiveRoot, agentId: 'god' });
  return JSON.stringify(JSON.parse(res.content[0].text));
};
const gitIn = (...a) => spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', ...a], { encoding: 'utf8' });
function rebasedApproval(s) {
  const approved = limeApprovalFor({ repo: s.repo, target: 'main', head: gitIn('-C', s.wt, 'rev-parse', 'HEAD').stdout.trim() }, '2026-12-07T00:24:08Z');
  fs.writeFileSync(path.join(s.repo, 'moved.txt'), 'm');
  gitIn('-C', s.repo, 'add', '.'); gitIn('-C', s.repo, 'commit', '-qm', 'moved');
  gitIn('-C', s.wt, 'rebase', '-q', 'main');
  return approved;
}

test('merge_preflight: a rebased head with the approved patch ids passes the approval hold', (t) => {
  const s = setup(t);
  const limeApproval = rebasedApproval(s);
  s.ledger(camp({ approvalRequired: true, approvalHeldAt: '2026-12-07T00:00:00Z', tokens: T_LOWER, limeApproval }));
  assert.doesNotMatch(preflight(s), /approval pending/);
});

test('merge_preflight: a head with different patch ids is held', (t) => {
  const s = setup(t);
  const limeApproval = rebasedApproval(s);
  fs.writeFileSync(path.join(s.wt, 'extra.txt'), 'x');
  gitIn('-C', s.wt, 'add', '.'); gitIn('-C', s.wt, 'commit', '-qm', 'extra');
  s.ledger(camp({ approvalRequired: true, tokens: T_LOWER, limeApproval }));
  assert.match(preflight(s), /approval pending/);
});

test('merge_preflight: a hold set after Lime answered is held despite limeApproval', (t) => {
  const s = setup(t);
  const limeApproval = rebasedApproval(s);
  s.ledger(camp({ approvalRequired: true, approvalHeldAt: '2026-12-08T00:00:00Z', tokens: T_LOWER, limeApproval }));
  assert.match(preflight(s), /approval pending/);
});
