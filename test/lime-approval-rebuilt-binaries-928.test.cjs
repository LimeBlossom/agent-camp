'use strict';

// Card task-20261216023645-928 (Lime 12-10: "If I say good on a merge, do not let it come back to ask me"): an approval
// survives a rebase that only rebuilds generated binaries, and a structural hold (visual-judgment step) with no stamp
// does not defeat it. Approvals Lime never gave, source changes and a risen token net still gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { limeApprovalCoverage, limeApprovalCarries, limeApprovalFor, limeApprovalNewCommits } = loadTs('src/main/approvedMerge.ts');
const { approvalHolds } = loadTs('src/main/harnessFfMerge.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const put = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const commitAll = (dir, msg) => { git('-C', dir, 'add', '-A'); git('-C', dir, 'commit', '-qm', msg); };
/** patch ids the way the code recorded them before generated binaries were excluded (DLLs included). */
const legacyIds = (repo, range) => {
  const log = spawnSync('git', ['-C', repo, 'log', '-p', '--no-color', '--no-merges', '--no-ext-diff', '--format=medium', range], { encoding: 'utf8' }).stdout;
  const ids = spawnSync('git', ['-C', repo, 'patch-id', '--stable'], { encoding: 'utf8', input: log }).stdout;
  return ids.split('\n').map((l) => l.split(' ')[0]).filter(Boolean).sort();
};

const ANSWERED = '2026-12-10T12:00:00Z';
const BEFORE = '2026-12-10T11:00:00Z';
const AFTER = '2026-12-10T13:00:00Z';
const STRUCTURAL = { id: 'c', steps: [{ kind: 'visual-judgment' }] };

/** main has a base; branch 'feature' adds src + a DLL. 'rebuilt' is the same source on a moved main with a different DLL. */
function fixture(t, { sourceChange = false } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'card928-'));
  t.after(() => rmTree(repo));
  git('init', '-q', '-b', 'main', repo);
  put(repo, 'base.txt', 'base\n');
  commitAll(repo, 'base');
  git('-C', repo, 'checkout', '-q', '-b', 'feature');
  put(repo, 'src.txt', 'feature source\n');
  fs.writeFileSync(path.join(repo, 'Core.dll'), Buffer.from([1, 2, 3, 4]));
  commitAll(repo, 'feature');
  const approvedHead = git('-C', repo, 'rev-parse', 'HEAD');
  git('-C', repo, 'checkout', '-q', 'main');
  put(repo, 'moved.txt', 'moved\n');
  fs.writeFileSync(path.join(repo, 'Core.dll'), Buffer.from([9, 9, 9]));
  commitAll(repo, 'main moved, DLL rebuilt');
  git('-C', repo, 'checkout', '-q', '-b', 'rebuilt');
  put(repo, 'src.txt', 'feature source\n');
  fs.writeFileSync(path.join(repo, 'Core.dll'), Buffer.from([7, 7, 7, 7, 7]));
  commitAll(repo, 'feature');
  if (sourceChange) { put(repo, 'extra.txt', 'new source code\n'); commitAll(repo, 'extra source'); }
  const rebuiltHead = git('-C', repo, 'rev-parse', 'HEAD');
  const newIds = limeApprovalFor({ repo, target: 'main', head: approvedHead }, ANSWERED).patchIds;
  const oldIds = legacyIds(repo, 'main..' + approvedHead);
  const rec = (patchIds) => ({ head: approvedHead, patchIds, answeredAt: ANSWERED, repo, target: 'main', net: 'same' });
  return { repo, approvedHead, rebuiltHead, newIds, oldIds, rec };
}
const cov = (f, card, rev, allow = true) => limeApprovalCoverage(card, f.repo, 'main', rev, undefined, allow);

test('A1 the approved head with a structural hold and no stamp is covered', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, limeApproval: f.rec(f.newIds) }, f.approvedHead), 'head');
});

test('A2 a Boss re-hold after the answer is not covered (approvalRequired true)', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, approvalRequired: true, approvalHeldAt: AFTER, limeApproval: f.rec(f.newIds) }, f.approvedHead), null);
});

test('A2b a Boss re-hold of a structural card after the answer is not covered, even with approvalRequired unset', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, approvalHeldAt: AFTER, limeApproval: f.rec(f.newIds) }, f.approvedHead), null);
});

test('A3 an unstamped approvalRequired hold is not covered', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, approvalRequired: true, limeApproval: f.rec(f.newIds) }, f.approvedHead), null);
});

test('A4 a stamp before the answer is covered with approvalRequired unset', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, approvalHeldAt: BEFORE, limeApproval: f.rec(f.newIds) }, f.approvedHead), 'head');
});

test('B1 a rebase that only rebuilds DLLs keeps the approval (matched by patch ids, not carried)', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, limeApproval: f.rec(f.newIds) }, f.rebuiltHead, false), 'rebase');
});

test('B1 patchIds of a record ignore a generated DLL', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.newIds, limeApprovalFor({ repo: f.repo, target: 'main', head: f.rebuiltHead }, ANSWERED).patchIds);
});

test('a legacy record survives a DLL-only rebase', (t) => {
  const f = fixture(t);
  assert.notDeepEqual(f.oldIds, f.newIds, 'fixture: the DLL must change the legacy ids');
  const card = { ...STRUCTURAL, limeApproval: f.rec(f.oldIds) };
  assert.notEqual(cov(f, card, f.rebuiltHead, false), null);
  assert.equal(limeApprovalNewCommits(card, f.repo, 'main', f.rebuiltHead), null, 'nothing past the approval');
});

test('a Boss re-hold after the answer is not carried across a DLL-only rebase', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, approvalHeldAt: AFTER, limeApproval: f.rec(f.oldIds) }, f.rebuiltHead), null);
});

test('a Boss re-hold is not carried across a rebase (new-format record)', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL, approvalHeldAt: AFTER, limeApproval: f.rec(f.newIds) }, f.rebuiltHead), null);
});

test('B2 a rebase that adds source code still re-asks', (t) => {
  const f = fixture(t, { sourceChange: true });
  const card = { ...STRUCTURAL, limeApproval: f.rec(f.newIds) };
  assert.equal(cov(f, card, f.rebuiltHead, false), null);
  assert.equal(limeApprovalNewCommits(card, f.repo, 'main', f.rebuiltHead).length, 1);
});

test('B3 a token net that rose to higher reopens the approval', (t) => {
  const f = fixture(t);
  const card = { ...STRUCTURAL, tokens: { net: 'higher' }, limeApproval: f.rec(f.newIds) };
  assert.equal(limeApprovalCarries(card, f.repo, 'main'), false);
  assert.equal(cov(f, card, f.rebuiltHead), null);
});

test('C1 a dismissed re-ask never blocks a card with a recorded approval', (t) => {
  const f = fixture(t);
  const dismissed = [
    { q: 'Merge ok? ![still](a.png)', a: 'not yet', dismissedAt: '2026-12-15T10:00:00Z' },
    { q: 'Merge ok again?', dismissedAt: '2026-12-15T11:00:00Z' }
  ];
  const card = { ...STRUCTURAL, humanQA: dismissed, limeApproval: f.rec(f.newIds) };
  assert.equal(approvalHolds({ ...card, steps: [] }).length, 0, 'dismissed asks add no hold');
  assert.equal(cov(f, card, f.rebuiltHead), 'rebase');
  assert.equal(cov(f, card, f.approvedHead), 'head');
});

test('C1b a live (undismissed) re-ask is still an open hold', () => {
  const card = { humanQA: [{ q: 'Merge ok again?' }] };
  assert.deepEqual(approvalHolds(card), ['an open ask to Lime']);
});

test('C2 a card Lime never approved stays gated', (t) => {
  const f = fixture(t);
  assert.equal(cov(f, { ...STRUCTURAL }, f.approvedHead), null);
  assert.equal(cov(f, { ...STRUCTURAL }, f.rebuiltHead), null);
});
