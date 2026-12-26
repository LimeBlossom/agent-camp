'use strict';

// Lime's yes and a passed review cover the commits he or the reviewer saw. A merge commit that carries content of its own
// is new work, on every path that compares two heads; one that only brings the target in is not.
// The two retries of an approved merge are in approved-merge-own-merge-retry.test.cjs.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { test, BRANCH, Q, TARGET, commit, git, makeRepos, put } = require('../test-support/approved-merge-fixture.cjs');
const { tipOf, passedAt } = require('../test-support/approved-merge-resume-fixture.cjs');
const { YES_AT, headOf, cleanMerge, mergeWith, ownMerge, gateRecord } = require('../test-support/own-merge-fixture.cjs');
const { approvalNewCommitsNote, attemptApprovedMerge, limeApprovalCoverage, limeApprovalFor, patchIds } = loadTs('src/main/approvedMerge.ts');
const { attemptReviewPassedMerge } = loadTs('src/main/reviewPassedMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const GREEN = '# tests 1\n# pass 1\n# fail 0';
const STEPS = [{ title: 'work', kind: 'code' }];

// ---- The other comparisons ----

/** A branch `change` moved past the head that was approved or reviewed. */
function moved(t, change) {
  const repos = makeRepos(t);
  const head = tipOf(repos);
  const ids = patchIds(repos.repo, `${TARGET}..${head}`);
  change(repos);
  return { repos, head, ids, tip: tipOf(repos), action: { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head, q: Q } };
}

test('a rebase done answered with content inside a merge commit does not land; a clean merge does', (t) => {
  const own = moved(t, ownMerge);
  const refused = attemptApprovedMerge(own.action, own.ids);
  assert.equal(refused.kind, 'exception');
  assert.match(refused.reason, /differs from the commits Lime approved/);
  assert.notEqual(headOf(own.repos), own.tip);
  assert.equal(attemptApprovedMerge(own.action, own.ids, undefined, [gateRecord(own.repos, own.head)]).kind, 'merged', 'the gate resolved it');
  const clean = moved(t, cleanMerge);
  assert.equal(attemptApprovedMerge(clean.action, clean.ids).kind, 'merged');
});

test('a review stands for a clean merge of the target on top of it', (t) => {
  const { action, ids, head } = moved(t, cleanMerge);
  assert.equal(attemptApprovedMerge(action, ids, (h) => ({ state: h === head ? 'clean' : 'none' })).kind, 'merged');
});

test('a passed review does not land content inside a later merge commit', (t) => {
  const own = moved(t, ownMerge);
  const refused = attemptReviewPassedMerge(passedAt(own.repos, own.head), GREEN, STEPS);
  assert.equal(refused.kind, 'fallback');
  assert.notEqual(headOf(own.repos), own.tip);
  const clean = moved(t, cleanMerge);
  assert.equal(attemptReviewPassedMerge(passedAt(clean.repos, clean.head), GREEN, STEPS).kind, 'merged');
});

test('a passed review covers a clean merge of the target, not content inside one', (t) => {
  const covers = ({ repos, head, tip }, resolutions) => new HiveManager(() => repos.tmp)
    .reviewPassedCoversTip(passedAt(repos, head), { repo: repos.repo, worktree: repos.wt, head: tip, target: TARGET }, resolutions);
  const own = moved(t, ownMerge);
  assert.equal(covers(own), false);
  assert.equal(covers(own, [gateRecord(own.repos, own.head)]), true, 'the gate resolved it');
  assert.equal(covers(moved(t, cleanMerge)), true);
});

test('the recorded approval covers a clean merge as a rebase, not content inside one', (t) => {
  const coverage = ({ repos, head, tip }, extra) => limeApprovalCoverage({ limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head }, YES_AT), ...extra }, repos.repo, TARGET, tip, BRANCH, false);
  const own = moved(t, ownMerge);
  assert.equal(coverage(own), null);
  assert.equal(coverage(own, { gateResolutions: [gateRecord(own.repos, own.head)] }), 'rebase');
  assert.equal(coverage(moved(t, cleanMerge)), 'rebase');
});

test('the new-commits note names a merge commit with content of its own, and no clean one', (t) => {
  const note = ({ repos, head, tip }) => approvalNewCommitsNote({ limeApproval: limeApprovalFor({ repo: repos.repo, target: TARGET, head }, YES_AT) }, repos.repo, TARGET, tip);
  const own = moved(t, ownMerge);
  assert.match(note(own), new RegExp(`the new commit: ${own.tip.slice(0, 8)} merge the target\\.`));
  const later = moved(t, (repos) => { cleanMerge(repos); commit(repos.wt, 'src/later.txt', 'later\n'); });
  assert.match(note(later), new RegExp(`the new commit: ${later.tip.slice(0, 8)} src/later.txt\\.`));
});

// ---- What counts as content of its own ----

const idsPast = ({ repos, ids, tip }) => patchIds(repos.repo, `${TARGET}..${tip}`).filter((id) => !ids.includes(id));

test('patch ids name a merge that drops the target, resolves a conflict by hand or has three parents', (t) => {
  const dropped = moved(t, (repos) => mergeWith(repos, () => fs.rmSync(path.join(repos.wt, 'moved.txt'))));
  assert.deepEqual(idsPast(dropped), [dropped.tip]);

  const resolved = moved(t, (repos) => {
    commit(repos.repo, 'src/feature.txt', 'target version\n');
    assert.throws(() => git('-C', repos.wt, 'merge', '-q', '--no-edit', TARGET), 'the merge conflicts');
    commit(repos.wt, 'src/feature.txt', 'both versions\n');
  });
  assert.deepEqual(idsPast(resolved), [resolved.tip]);

  const octopus = moved(t, (repos) => {
    commit(repos.repo, 'moved.txt', 'target moved\n');
    git('-C', repos.repo, 'branch', 'side', 'HEAD~1');
    const side = git('-C', repos.repo, 'commit-tree', '-p', 'side', '-m', 'side', 'side^{tree}');
    git('-C', repos.wt, 'merge', '-q', '--no-edit', TARGET, side);
  });
  assert.ok(idsPast(octopus).includes(octopus.tip));
});

test('a binary rebuilt inside a merge of the target is not content of its own, unless generated files count', (t) => {
  const rebuilt = moved(t, (repos) => mergeWith(repos, () => put(repos.wt, 'lib/built.dll', 'rebuilt\0')));
  assert.deepEqual(idsPast(rebuilt), []);
  assert.ok(patchIds(rebuilt.repos.repo, `${TARGET}..${rebuilt.tip}`, true).includes(rebuilt.tip));
});
