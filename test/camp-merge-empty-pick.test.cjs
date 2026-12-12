'use strict';

require('../test-support/fixture-identity.cjs');

// Card task-20261206170227-2097: a commit already on the target (same patch, other sha) is empty after the
// cherry-pick. The merge skips it, lands the rest, and reports the skipped shas as already present.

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
function commit(dir, file, text, message = file) {
  fs.writeFileSync(path.join(dir, file), text);
  git('-C', dir, 'add', file);
  const res = git('-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', message);
  assert.equal(res.status, 0, res.stderr);
}

test('a commit already on the target is skipped and reported, and the rest of the branch lands', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-empty-'));
  try {
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    git('init', '-b', 'main', repo);
    commit(repo, 'base.txt', 'base\n');
    git('clone', repo, wt);
    git('-C', wt, 'checkout', '-b', 'feature');
    commit(wt, 'Thing.meta', 'guid: 1\n');
    const dup = sha(wt, 'HEAD');
    commit(wt, 'code.txt', 'code\n');
    const tip = sha(wt, 'HEAD');
    commit(repo, 'Thing.meta', 'guid: 1\n', 'Thing.meta landed by hand');
    commit(repo, 'moved.txt', 'target moved\n');

    const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'main' });

    assert.equal(res.ok, true, res.error);    assert.equal(res.mode, 'cherry-pick');
    assert.deepEqual(res.alreadyPresent, [dup]);
    assert.equal(fs.readFileSync(path.join(repo, 'code.txt'), 'utf8'), 'code\n');
    assert.equal(git('-C', repo, 'rev-list', '--count', 'main').stdout.trim(), '4', 'base, meta, moved, and only the code commit picked');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'CHERRY_PICK_HEAD')), false);
    assert.notEqual(sha(repo, 'main'), tip);
  } finally {
    rmTree(tmp);
  }
});

test('a real conflict still aborts the merge and restores the target', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-empty-'));
  try {
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    git('init', '-b', 'main', repo);
    commit(repo, 's.txt', 'base\n');
    git('clone', repo, wt);
    git('-C', wt, 'checkout', '-b', 'feature');
    commit(wt, 's.txt', 'feature\n');
    commit(repo, 's.txt', 'main\n');
    const start = sha(repo, 'main');
    const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'main' });
    assert.equal(res.ok, false);
    assert.match(res.error, /Cherry-pick failed/);
    assert.equal(sha(repo, 'main'), start);
  } finally {
    rmTree(tmp);
  }
});
