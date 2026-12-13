'use strict';

require('../test-support/fixture-identity.cjs');

// A head the gate resolved a conflict on stands on the review and approval of the head it was resolved from, and only then.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveGateConflict, asyncGit } = loadTs('src/main/gateConflict.ts');
const { gateResolutionsOf, withGateResolution, resolvedFromChain, GATE_RESOLUTIONS_KEPT } = loadTs('src/main/gateResolution.ts');
const { limeApprovalCovers, limeApprovalCoverage, limeApprovalFor, attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');
const { cardBranchIntegrated } = loadTs('src/main/harnessFfMerge.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/fix';
const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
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

/** A conflicted branch whose conflict the gate resolved; with onResolved the worker checkout is moved onto the resolved tip. */
async function resolvedRepo(t, { onResolved = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-inherit-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'app.txt', 'a\nb\nc\n');
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'app.txt', 'a\nbranch\nc\n');
  commit(repo, 'app.txt', 'a\ntarget\nc\n');
  const base = git('-C', repo, 'rev-parse', TARGET);
  const original = git('-C', wt, 'rev-parse', 'HEAD');
  const agent = async (request) => {
    if (request.role === 'resolver') { put(request.cwd, 'app.txt', 'a\nboth\nc\n'); return { ok: true, text: 'ok' }; }
    return { ok: true, text: 'VERDICT: {"ok": true, "why": "fine"}' };
  };
  const out = await resolveGateConflict({ repo, target: TARGET, branch: BRANCH, base, original }, { git: asyncGit, agent, now: Date.now });
  assert.equal(out.ok, true, JSON.stringify(out));
  const resolved = out.plan.candidate;
  if (onResolved) git('-C', wt, 'reset', '-q', '--hard', resolved);
  return { tmp, repo, wt, base, original, resolved, record: out.plan.resolution };
}

const approvedCard = (f, extra = {}) => ({
  limeApproval: limeApprovalFor({ repo: f.repo, target: TARGET, head: f.original }, '2026-12-11T12:00:00.000Z'),
  approvalHeldAt: '2026-12-11T11:00:00.000Z',
  ...extra
});

test('the approval of the original head reaches the resolved head through the gate record, and carries to it without one (3961)', async (t) => {
  const f = await resolvedRepo(t);
  assert.equal(limeApprovalCoverage(approvedCard(f), f.repo, TARGET, f.original), 'head');
  assert.equal(limeApprovalCoverage(approvedCard(f, { gateResolutions: [f.record] }), f.repo, TARGET, f.resolved), 'rebase');
  // Card 3961: Lime's good belongs to the card, so a resolved head is carried even without the record.
  assert.equal(limeApprovalCoverage(approvedCard(f), f.repo, TARGET, f.resolved), 'carried', 'the patch ids differ, but the approval is the card\'s');
  const unrelated = { ...f.record, original: 'f'.repeat(40) };
  assert.equal(limeApprovalCoverage(approvedCard(f, { gateResolutions: [unrelated] }), f.repo, TARGET, f.resolved), 'carried');
  // A net moved to higher ends the carry; the gate record still ties the resolved head to the approved one.
  const higher = { tokens: { net: 'higher' } };
  assert.equal(limeApprovalCovers(approvedCard(f, higher), f.repo, TARGET, f.resolved), false, 'net higher: no carry without the record');
  assert.equal(limeApprovalCovers(approvedCard(f, { ...higher, gateResolutions: [f.record] }), f.repo, TARGET, f.resolved), true);
  assert.equal(limeApprovalCovers({ gateResolutions: [f.record] }, f.repo, TARGET, f.resolved), false, 'no approval, nothing to inherit');
});

test('a resolution of a resolution still reaches the approved head', async (t) => {
  const f = await resolvedRepo(t);
  const again = git('-C', f.repo, 'commit-tree', '-p', f.resolved, '-m', 'again', f.resolved + '^{tree}');
  const second = { ...f.record, original: f.resolved, resolved: again };
  const card = approvedCard(f, { gateResolutions: [f.record, second] });
  assert.deepEqual(resolvedFromChain(gateResolutionsOf(card), second.resolved), [f.resolved, f.original]);
  assert.equal(limeApprovalCovers(card, f.repo, TARGET, second.resolved), true);
});

test('the record helpers keep valid rows, replace by resolved sha and cap the list', async (t) => {
  const f = await resolvedRepo(t);
  assert.deepEqual(gateResolutionsOf({ gateResolutions: [f.record, { resolved: 'x' }, null, { ...f.record, verdict: { ok: false } }] }), [f.record]);
  assert.equal(withGateResolution({ gateResolutions: [f.record] }, f.record).length, 1);
  let rows = [];
  for (let i = 0; i < GATE_RESOLUTIONS_KEPT + 2; i++) rows = withGateResolution({ gateResolutions: rows }, { ...f.record, resolved: String(i).repeat(40) });
  assert.equal(rows.length, GATE_RESOLUTIONS_KEPT);
});

test('the approved merge of a resolved head needs no review of its own when the original head was reviewed clean', async (t) => {
  const f = await resolvedRepo(t, { onResolved: true });
  const action = { type: 'merge', repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: f.original };
  const review = (head) => ({ state: head === f.original ? 'clean' : 'none' });
  const refused = attemptApprovedMerge(action, undefined, review);
  assert.equal(refused.kind, 'exception');
  assert.match(refused.reason, /moved since the ask/);
  const unreviewed = { ...action, head: f.resolved };
  const waiting = attemptApprovedMerge(unreviewed, undefined, review);
  assert.equal(waiting.kind, 'review-wait', JSON.stringify(waiting));
  const landed = attemptApprovedMerge(action, undefined, review, [f.record]);
  assert.equal(landed.kind, 'merged', JSON.stringify(landed));
  assert.equal(git('-C', f.repo, 'rev-parse', TARGET), f.resolved);
});

test('a blocking review of the original head blocks the resolved head too', async (t) => {
  const f = await resolvedRepo(t, { onResolved: true });
  const action = { type: 'merge', repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: f.original };
  const review = (head) => (head === f.original ? { state: 'blocking', blocking: ['a finding'] } : { state: 'none' });
  const held = attemptApprovedMerge(action, undefined, review, [f.record]);
  assert.equal(held.kind, 'review-blocked');
  assert.deepEqual(held.blocking, ['a finding']);
});

test('a rebase retry that expects the approved patch ids accepts the resolved head only with the record', async (t) => {
  const f = await resolvedRepo(t, { onResolved: true });
  const approvedIds = limeApprovalFor({ repo: f.repo, target: TARGET, head: f.original }, 'x').patchIds;
  const action = { type: 'merge', repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: f.original };
  const refused = attemptApprovedMerge(action, approvedIds);
  assert.equal(refused.kind, 'exception');
  assert.match(refused.reason, /differs from the commits Lime approved/);
  const landed = attemptApprovedMerge(action, approvedIds, undefined, [f.record]);
  assert.equal(landed.kind, 'merged', JSON.stringify(landed));
});

test('a branch whose resolved commit landed counts as integrated with a recorded merge, and not without the record', async (t) => {
  const f = await resolvedRepo(t);
  git('-C', f.repo, 'merge', '-q', '--ff-only', f.resolved);
  const card = { project: 'PokeCamp', branch: BRANCH, merges: [{ sha: f.resolved, repo: f.repo, target: TARGET }] };
  const deps = { repos: { Camp: f.repo } };
  assert.equal(cardBranchIntegrated(card, deps), false);
  assert.equal(cardBranchIntegrated({ ...card, gateResolutions: [f.record] }, deps), true);
  assert.equal(cardBranchIntegrated({ ...card, merges: [], gateResolutions: [f.record] }, deps), false, 'a merge recorded on the card is still required');
});
