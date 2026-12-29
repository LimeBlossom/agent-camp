'use strict';
// approvedMerge.ts git calls on a scripted git (setApprovedGit + hiveSeams fakeGitRunner): no child process.
// The real-git adapter twin is test/approved-merge-git-adapter.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const am = loadTs('src/main/approvedMerge.ts');
const { fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const TARGET = 'lime/local';
const withGit = (rules, fn) => {
  // The card's commits start at BASE unless a test says otherwise.
  const fake = fakeGitRunner([...rules, ['merge-base', 'BASE\n']]);
  const restore = am.setApprovedGit(fake);
  try { return fn(fake); } finally { restore(); }
};
const approvedCard = (over = {}, approval = {}) => ({
  approvalHeldAt: '2026-12-10T13:00:00Z',
  tokens: { net: 'same' },
  limeApproval: { head: H1, patchIds: ['p1'], answeredAt: '2026-12-10T14:00:00Z', net: 'same', repo: '/r', target: TARGET, branch: 'w1/feature', ...approval },
  ...over
});

test('setApprovedGit routes every approvedMerge git call to the runner and the restore puts the real one back', () => {
  const fake = fakeGitRunner([['rev-parse', H1 + '\n']]);
  const restore = am.setApprovedGit(fake);
  assert.equal(am.git('/wt', ['rev-parse', 'HEAD']).stdout.trim(), H1);
  assert.deepEqual(fake.calls.map((c) => [c.cwd, c.args]), [['/wt', ['rev-parse', 'HEAD']]]);
  restore();
  assert.equal(am.git('/definitely/not/a/dir', ['rev-parse', 'HEAD']).status !== 0, true, 'back on real git');
  assert.equal(fake.calls.length, 1, 'the fake saw nothing after restore');
});

test('resolveBranchTip reads refs/heads/<branch> and rejects a non-sha or a failed rev-parse', () => {
  withGit([['rev-parse --verify -q refs/heads/w1/x^{commit}', H1 + '\n']], (f) => {
    assert.equal(am.resolveBranchTip('/wt', 'w1/x'), H1);
    assert.deepEqual(f.calls[0].args, ['rev-parse', '--verify', '-q', 'refs/heads/w1/x^{commit}']);
  });
  withGit([[/./, { status: 1 }]], () => assert.equal(am.resolveBranchTip('/wt', 'w1/x'), null));
  withGit([[/./, 'not-a-sha\n']], () => assert.equal(am.resolveBranchTip('/wt', 'w1/x'), null));
});

test('headOnBranch needs the commit to exist and be an ancestor of the branch', () => {
  withGit([['rev-parse', H1 + '\n'], ['merge-base --is-ancestor', { status: 0 }]], (f) => {
    assert.equal(am.headOnBranch('/wt', 'w1/x', 'not-a-sha'), null, 'a non-sha head never reaches git');
    assert.equal(am.headOnBranch('/wt', 'w1/x', H1), H1);
    assert.deepEqual(f.calls[1].args, ['merge-base', '--is-ancestor', H1, 'refs/heads/w1/x']);
  });
  withGit([['rev-parse', H1 + '\n'], ['merge-base', { status: 1 }]], () => assert.equal(am.headOnBranch('/wt', 'w1/x', H1), null));
  withGit([['rev-parse', { status: 1 }]], () => assert.equal(am.headOnBranch('/wt', 'w1/x', H1), null));
});

test('patchIds pipes the log through patch-id and returns the sorted ids; a failing step is null', () => {
  withGit([['log -p', 'DIFF TEXT'], ['patch-id --stable', 'idB c1\nidA c2\n']], (f) => {
    assert.deepEqual(am.patchIds('/r', 'lime/local..' + H1), ['idA', 'idB']);
    assert.equal(f.calls[1].input, 'DIFF TEXT');
  });
  withGit([['log -p', { status: 128 }]], () => assert.equal(am.patchIds('/r', 'x'), null));
  withGit([['log -p', 'D'], ['patch-id', { status: 1 }]], () => assert.equal(am.patchIds('/r', 'x'), null));
});

test('limeApprovalFor records the pinned head, the patch ids of target..head and the short branch', () => {
  withGit([['log -p', 'D'], ['patch-id', 'p2 c\np1 d\n']], (f) => {
    const a = am.limeApprovalFor({ repo: '/r', target: TARGET, head: H1, branch: 'refs/heads/w1/feature' }, '2026-12-10T14:00:00Z', 'same');
    assert.deepEqual(a.patchIds, ['p1', 'p2']);
    assert.equal(a.head, H1);
    assert.equal(a.net, 'same');
    assert.equal(a.branch, 'w1/feature');
    assert.ok(f.calls.some((c) => c.args.includes('BASE..' + H1)));
  });
});

test('limeApprovalCovers: the approved head is covered, a different head with other patch ids is carried until the net goes higher', () => {
  withGit([['rev-parse --verify -q refs/heads/w1/feature^{commit}', H1 + '\n']], () =>
    assert.equal(am.limeApprovalCoverage(approvedCard(), '/r', TARGET, 'refs/heads/w1/feature', 'w1/feature'), 'head'));
  const fixedHead = [['rev-parse --verify -q refs/heads/w1/feature^{commit}', H2 + '\n'], ['log -p', (c) => c.args.some((x) => x.includes(H1)) ? 'OLD' : 'NEW'], ['patch-id', (c) => (c.input === 'OLD' ? 'p1 c\n' : 'p9 c\n')]];
  withGit(fixedHead, () => {
    assert.equal(am.limeApprovalCovers(approvedCard(), '/r', TARGET, 'refs/heads/w1/feature'), true, 'carried to the fixed head');
    assert.equal(am.limeApprovalCoverage(approvedCard(), '/r', TARGET, 'refs/heads/w1/feature'), 'carried');
  });
  withGit(fixedHead, () => {
    const higher = approvedCard({ tokens: { net: 'higher' } });
    assert.equal(am.limeApprovalCovers(higher, '/r', TARGET, 'refs/heads/w1/feature'), false, 'net higher: not carried');
  });
  withGit(fixedHead, () => assert.equal(am.limeApprovalCovers(approvedCard(), '/r', TARGET, 'refs/heads/w1/feature', 'w1/other'), false, 'another branch'));
  withGit(fixedHead, () => assert.equal(am.limeApprovalCovers(approvedCard({ approvalHeldAt: '2026-12-10T15:00:00Z' }), '/r', TARGET, 'refs/heads/w1/feature'), false, 'held after Lime answered'));
});

test('limeApprovalCoverage: a rebase with the same patch ids is covered as rebase', () => {
  withGit([['rev-parse --verify -q', H2 + '\n'], ['log -p', 'D'], ['patch-id', 'p1 c\n']], () =>
    assert.equal(am.limeApprovalCoverage(approvedCard(), '/r', TARGET, 'refs/heads/w1/feature'), 'rebase'));
});

test('approvalNewCommitsNote names the commits past the approved patch ids and stays empty otherwise', () => {
  const log = H2 + ' new work\n' + H1 + ' old work\n';
  const rules = [['log --no-merges --format=%H %s BASE..refs/heads/w1/feature ^lime/local', log], ['log -p', (c) => c.args.some((x) => x.startsWith(H1)) ? 'OLD' : 'NEW'],
    ['patch-id', (c) => (c.input === 'OLD' ? 'p1 x\n' : 'pNew y\n')]];
  withGit(rules, () => {
    const note = am.approvalNewCommitsNote(approvedCard(), '/r', TARGET, 'refs/heads/w1/feature');
    assert.match(note, /ask her only about the new commit: bbbbbbbb new work\./);
  });
  withGit([['log --no-merges', { status: 1 }]], () => assert.equal(am.approvalNewCommitsNote(approvedCard(), '/r', TARGET, 'x'), ''));
  assert.equal(am.approvalNewCommitsNote({}, '/r', TARGET, 'x'), '', 'no approval, no git');
});

test('attemptApprovedMerge on a target repo that left its target branch is a target-repo infra exception, with no merge call', () => {
  withGit([['symbolic-ref --short -q HEAD', 'side\n']], (f) => {
    const r = am.attemptApprovedMerge({ type: 'merge', repo: '/r', worktree: '/wt', branch: 'w1/feature', target: TARGET, head: H1, q: 'q' });
    assert.equal(r.kind, 'exception');
    assert.equal(r.infra, 'target-repo');
    assert.match(r.reason, /the target repo is on side, not lime\/local/);
    assert.equal(f.calls.some((c) => c.args[0] === 'merge'), false);
  });
  withGit([['symbolic-ref', { status: 1 }]], () => {
    const r = am.attemptApprovedMerge({ type: 'merge', repo: '/r', worktree: '/wt', branch: 'w1/feature', target: TARGET, head: H1, q: 'q' });
    assert.match(r.reason, /a detached HEAD/);
  });
});
