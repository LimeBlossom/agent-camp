'use strict';

// Card task-20261207005707-2157: Lime's approval of a merge ask (card.limeApproval) covers any head carrying the same
// patch ids, so the merge tool and the auto-merge gate honour it after a rebase.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');
const { patchIds, limeApprovalNewCommits, limeApprovalCovers } = loadTs('src/main/approvedMerge.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir, file, text) => {
  fs.writeFileSync(path.join(dir, file), text);
  git('-C', dir, 'add', file);
  git('-C', dir, 'commit', '-qm', file);
};

/** A target that moved after the branch forked, then the branch rebased onto it: same patches, new shas. */
function fixture(t, card) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-lime-approval-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt');
  const hive = path.join(tmp, 'hive');
  git('init', '-q', '-b', 'main', repo);
  commit(repo, 'base.txt', 'base\n');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feature', wt, 'main');
  commit(wt, 'a.txt', 'a\n');
  commit(wt, 'b.txt', 'b\n');
  const approvedHead = git('-C', wt, 'rev-parse', 'HEAD');
  const ids = patchIds(repo, `main..${approvedHead}`);
  commit(repo, 'moved.txt', 'moved\n');
  git('-C', wt, 'rebase', '-q', 'main');
  fs.mkdirSync(hive, { recursive: true });
  const write = (over) => fs.writeFileSync(path.join(hive, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'c', project: 'PokeCamp', approvalRequired: true, approvalHeldAt: '2026-12-07T00:00:00Z', ...card, ...over }] }));
  return { repo, wt, hive, approvedHead, ids, write, rebasedHead: git('-C', wt, 'rev-parse', 'HEAD') };
}
const merge = (f) => mergeBranch({ repo: f.repo, worktree: f.wt, branch: 'feature', target: 'main', cardId: 'c', hiveRoot: f.hive });

test('a held card with no recorded approval still refuses the merge', (t) => {
  const f = fixture(t, {});
  f.write({});
  const res = merge(f);
  assert.equal(res.ok, false);
  assert.match(res.error, /approval/i);
});

test('a rebased head with the approved patch ids merges on the recorded approval', (t) => {
  const f = fixture(t, {});
  assert.notEqual(f.rebasedHead, f.approvedHead);
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: '2026-12-07T00:24:08Z' } });
  const res = merge(f);
  assert.equal(res.ok, true, res.error);
});

// Card 3961: a head with other patch ids is covered too (the approval belongs to the card), unless the token net moved
// to higher since Lime approved; that keeps the 2157 refusal.
test('a head with different patch ids is not covered once the token net moved to higher', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'c.txt', 'not approved\n');
  f.write({ tokens: { net: 'higher', adds: 'x', removes: 'x', payer: 'boss', reason: 'x' }, limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: '2026-12-07T00:24:08Z' } });
  const res = merge(f);
  assert.equal(res.ok, false);
  assert.match(res.error, /approval/i);
});

test('a held head carrying the approved commits plus a new one names only the new commit in the refusal', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'c.txt', 'not approved\n');
  f.write({ tokens: { net: 'higher', adds: 'x', removes: 'x', payer: 'boss', reason: 'x' }, limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: '2026-12-07T00:24:08Z' } });
  const res = merge(f);
  assert.equal(res.ok, false);
  assert.match(res.error, /ask her only about the new commit: [0-9a-f]{8} c\.txt\./);
  assert.doesNotMatch(res.error, /a\.txt|b\.txt/);
});

test('card 3961: a head with a new commit merges on the carried approval when nothing was flagged', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'c.txt', 'merge-review fix\n');
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: '2026-12-07T00:24:08Z' } });
  const res = merge(f);
  assert.equal(res.ok, true, res.error);
});

test('limeApprovalNewCommits is null for an exact match, a missing approval, or a branch that dropped an approved commit', (t) => {
  const f = fixture(t, {});
  const card = { limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: 'x' } };
  assert.equal(limeApprovalNewCommits(card, f.repo, 'main', 'feature'), null);
  assert.equal(limeApprovalNewCommits({}, f.repo, 'main', 'feature'), null);
  git('-C', f.wt, 'reset', '-q', '--hard', 'HEAD~1');
  commit(f.wt, 'c.txt', 'other\n');
  assert.equal(limeApprovalNewCommits(card, f.repo, 'main', 'feature'), null);
});

test('a finding-fix head (approved commits plus a fix) merges once the review send-back is recorded', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'fix.txt', 'fix\n');
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: '2026-12-07T00:24:08Z', findingFixFrom: f.rebasedHead } });
  const res = merge(f);
  assert.equal(res.ok, true, res.error);
});

test('the same extra commit without a recorded send-back still waits on Lime', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'fix.txt', 'fix\n');
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: 'x' } });
  assert.equal(merge(f).ok, false);
});

// Card 3961: the approval belongs to the card, so a rework that dropped an approved commit still merges on it (the
// merge review gates that head); only a move to a higher token net brings it back to Lime.
test('a finding-fix head that dropped an approved commit merges on the carried approval', (t) => {
  const f = fixture(t, {});
  git('-C', f.wt, 'reset', '-q', '--hard', 'HEAD~1');
  commit(f.wt, 'fix.txt', 'fix\n');
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: '2026-12-07T00:24:08Z', findingFixFrom: f.rebasedHead } });
  const res = merge(f);
  assert.equal(res.ok, true, res.error);
});

test('a finding-fix head that dropped an approved commit is not covered once the token net moved to higher', (t) => {
  const f = fixture(t, {});
  git('-C', f.wt, 'reset', '-q', '--hard', 'HEAD~1');
  commit(f.wt, 'fix.txt', 'fix\n');
  f.write({ tokens: { net: 'higher', adds: 'x', removes: 'x', payer: 'boss', reason: 'x' }, limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: '2026-12-07T00:24:08Z', findingFixFrom: f.rebasedHead } });
  assert.equal(merge(f).ok, false);
});

// Card task-20261211013805-lo6o2f: an approval recorded for another branch does not cover this one, on the patch-id and
// finding-fix paths, through netHigherMergeHold's FETCH_HEAD call (mergeBranch passes the branch it fetched).
const AT = '2026-12-07T00:24:08Z';

test('a rebased head is refused when the approval was recorded for another branch', (t) => {
  const f = fixture(t, {});
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: AT, branch: 'other' } });
  const res = merge(f);
  assert.equal(res.ok, false);
  assert.match(res.error, /approval/i);
});

test('the same rebased head merges when the approval names this branch', (t) => {
  const f = fixture(t, {});
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: AT, branch: 'feature' } });
  const res = merge(f);
  assert.equal(res.ok, true, res.error);
});

test('a finding-fix head is refused when the approval was recorded for another branch', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'fix.txt', 'fix\n');
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: AT, findingFixFrom: f.rebasedHead, branch: 'other' } });
  const res = merge(f);
  assert.equal(res.ok, false);
  assert.match(res.error, /approval/i);
});

test('a finding-fix head merges when the approval names this branch', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'fix.txt', 'fix\n');
  f.write({ limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: AT, findingFixFrom: f.rebasedHead, branch: 'feature' } });
  const res = merge(f);
  assert.equal(res.ok, true, res.error);
});

test('limeApprovalCovers: the findingFixFrom path honours the branch, a refs/heads name matches its short form', (t) => {
  const f = fixture(t, {});
  commit(f.wt, 'fix.txt', 'fix\n');
  const card = (branch) => ({ approvalHeldAt: '2026-12-07T00:00:00Z', limeApproval: { head: f.approvedHead, patchIds: f.ids, answeredAt: AT, findingFixFrom: f.rebasedHead, branch } });
  const rev = 'refs/heads/feature';
  assert.equal(limeApprovalCovers(card('feature'), f.repo, 'main', rev, 'feature'), true);
  assert.equal(limeApprovalCovers(card('feature'), f.repo, 'main', rev, 'refs/heads/feature'), true);
  assert.equal(limeApprovalCovers(card('other'), f.repo, 'main', rev, 'feature'), false);
  assert.equal(limeApprovalCovers(card(undefined), f.repo, 'main', rev, 'feature'), true);
});
