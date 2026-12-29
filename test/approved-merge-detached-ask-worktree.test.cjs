'use strict';

// An approval can store a reviewer's detached copy of the branch as its worktree. That copy never moves, so its
// worktree-tip check failed on every retry and the approved merge never landed (card wwr-tooltip-thin-text-faint).

const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { test, BRANCH, TARGET, commit, git, makeRepos } = require('../test-support/approved-merge-fixture.cjs');
const { attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');

function detachedCopy(repos, at) {
  const copy = path.join(repos.scratch, 'reviewer', 'MD-copy');
  git('-C', repos.repo, 'worktree', 'add', '-q', '--detach', copy, at);
  return copy;
}

// A typecheck script makes the preflight pin its checks to the branch tip, as GravityTactics' release compile does.
function reposWithTypecheck(t) {
  const repos = makeRepos(t);
  commit(repos.wt, 'package.json', JSON.stringify({ scripts: { typecheck: 'true' } }));
  return repos;
}

const actionFor = (repos, worktree) => ({ type: 'merge', repo: repos.repo, worktree, branch: BRANCH, target: TARGET, head: git('-C', repos.wt, 'rev-parse', 'HEAD').trim(), q: 'q' });

test('an approval whose stored worktree is a detached copy behind the tip still lands the approved tip', (t) => {
  const repos = reposWithTypecheck(t);
  const older = git('-C', repos.wt, 'rev-parse', 'HEAD').trim();
  commit(repos.wt, 'src/more.txt', 'more work\n');
  const copy = detachedCopy(repos, older);
  const out = attemptApprovedMerge(actionFor(repos, copy));
  assert.equal(out.kind, 'merged', JSON.stringify(out));
  assert.equal(git('-C', repos.repo, 'rev-parse', TARGET).trim(), git('-C', repos.wt, 'rev-parse', 'HEAD').trim());
  assert.equal(git('-C', copy, 'rev-parse', 'HEAD').trim(), older, 'the reviewer copy is left alone');
});

test('a detached copy with no worktree on the branch lands the tip from a snapshot', (t) => {
  const repos = reposWithTypecheck(t);
  const older = git('-C', repos.wt, 'rev-parse', 'HEAD').trim();
  commit(repos.wt, 'src/more.txt', 'more work\n');
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD').trim();
  git('-C', repos.wt, 'checkout', '-q', '--detach');
  const copy = detachedCopy(repos, older);
  const out = attemptApprovedMerge({ ...actionFor(repos, copy), head: tip });
  assert.equal(out.kind, 'merged', JSON.stringify(out));
  assert.equal(git('-C', repos.repo, 'rev-parse', TARGET).trim(), tip);
});
