'use strict';

// The merge tool is all-or-nothing: any failure after it starts moving the target
// leaves the target at the sha it started from, says so, and leaves dirty and
// untracked files alone.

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

test('a cherry-pick merge whose third of four commits conflicts leaves the target at its starting sha', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-rollback-'));
  try {
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    git('init', '-b', 'main', repo);
    commit(repo, 'shared.txt', 'base\n');
    commit(repo, 'notes.txt', 'tracked\n');
    git('clone', repo, wt);
    git('-C', wt, 'checkout', '-b', 'feature');
    commit(wt, 'one.txt', '1');
    commit(wt, 'two.txt', '2');
    commit(wt, 'shared.txt', 'feature side\n');
    commit(wt, 'four.txt', '4');
    commit(repo, 'shared.txt', 'main side\n');

    const start = sha(repo, 'main');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'dirty edit\n');
    fs.writeFileSync(path.join(repo, 'scratch.txt'), 'untracked\n');

    const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'main' });

    assert.equal(res.ok, false);
    assert.match(res.error, /Cherry-pick failed/);
    assert.match(res.error, new RegExp(`restored to ${start.slice(0, 12)}`));
    assert.equal(sha(repo, 'main'), start, 'the two clean picks before the conflict must be undone');
    assert.equal(sha(repo, 'HEAD'), start);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'CHERRY_PICK_HEAD')), false);
    assert.equal(fs.existsSync(path.join(repo, 'one.txt')), false);
    assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'dirty edit\n');
    assert.equal(fs.readFileSync(path.join(repo, 'scratch.txt'), 'utf8'), 'untracked\n');
    assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'main side\n');
  } finally {
    rmTree(tmp);
  }
});

test('a fast-forward whose target checkout fails merges nothing into whichever branch is checked out', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-ff-checkout-'));
  try {
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    const holder = path.join(tmp, 'holder');
    git('init', '-b', 'main', repo);
    commit(repo, 'a.txt', 'a');
    git('-C', repo, 'checkout', '-b', 'other');
    git('-C', repo, 'worktree', 'add', holder, 'main');
    git('clone', repo, wt);
    git('-C', wt, 'checkout', '-b', 'feature', 'origin/main');
    commit(wt, 'b.txt', 'b');

    const otherStart = sha(repo, 'other');
    const mainStart = sha(repo, 'main');
    const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'main' });

    assert.equal(res.ok, false);
    assert.match(res.error, /checkout/i);
    assert.equal(sha(repo, 'other'), otherStart, 'the checked-out branch must not take the merge');
    assert.equal(sha(repo, 'main'), mainStart);
  } finally {
    rmTree(tmp);
  }
});

test('a rejected push keeps the merge and reports the push failure (card 2232)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-push-rollback-'));
  try {
    const remote = path.join(tmp, 'remote.git');
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    const other = path.join(tmp, 'other');
    git('init', '--bare', '-b', 'main', remote);
    git('clone', remote, repo);
    git('-C', repo, 'checkout', '-b', 'main');
    commit(repo, 'a.txt', 'a');
    git('-C', repo, 'push', '-u', 'origin', 'main');
    git('clone', repo, wt);
    git('-C', wt, 'checkout', '-b', 'feature');
    commit(wt, 'b.txt', 'b');
    git('clone', remote, other);
    commit(other, 'd.txt', 'remote moved');
    git('-C', other, 'push', 'origin', 'main');

    const start = sha(repo, 'main');
    fs.writeFileSync(path.join(repo, 'scratch.txt'), 'untracked\n');
    const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'main' });

    assert.equal(res.ok, true);
    assert.equal(res.push, 'failed');
    assert.ok(res.pushError);
    assert.notEqual(sha(repo, 'main'), start);
    assert.equal(fs.existsSync(path.join(repo, 'b.txt')), true);
    assert.equal(fs.readFileSync(path.join(repo, 'scratch.txt'), 'utf8'), 'untracked\n');
  } finally {
    rmTree(tmp);
  }
});
