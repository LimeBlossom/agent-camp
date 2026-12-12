'use strict';

// A target named like a remote ref (lime/local with a remote called lime) must
// still move refs/heads/<target>; the merge reports ok only when it did.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
const sha = (dir, ref) => git('-C', dir, 'rev-parse', ref).stdout.trim();
function commit(dir, file, text) {
  fs.writeFileSync(path.join(dir, file), text);
  git('-C', dir, 'add', file);
  const res = git('-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', file);
  assert.equal(res.status, 0, res.stderr);
}

test('a target whose name matches a remote-tracking ref still moves the local branch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-ambig-'));
  try {
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    git('init', '-b', 'main', repo);
    commit(repo, 'a.txt', 'a');
    git('-C', repo, 'branch', 'lime/local');
    // A stale remote-tracking ref refs/remotes/lime/local at a different commit.
    git('-C', repo, 'checkout', '-q', 'lime/local');
    commit(repo, 'stale.txt', 's');
    const stale = sha(repo, 'HEAD');
    git('-C', repo, 'checkout', '-q', 'main');
    git('-C', repo, 'branch', '-f', 'lime/local', 'main');
    git('-C', repo, 'update-ref', 'refs/remotes/lime/local', stale);
    git('-C', repo, 'tag', 'lime/local', 'main');
    git('clone', repo, wt);
    git('-C', wt, 'checkout', '-b', 'feature', 'origin/lime/local');
    commit(wt, 'b.txt', 'b');
    const tip = sha(wt, 'HEAD');
    git('-C', wt, 'tag', 'feature', 'HEAD~1');

    const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'lime/local' });

    assert.equal(res.ok, true, res.error);
    assert.equal(sha(repo, 'refs/heads/lime/local'), tip);
    assert.equal(res.newHead, tip);
  } finally {
    rmTree(tmp);
  }
});
