'use strict';
// The real-git twin of approved-merge-git-unit.test.cjs: nodeApprovedGit against a throwaway repo.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const am = loadTs('src/main/approvedMerge.ts');
const g = (...a) => { const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

test('nodeApprovedGit and the helpers on top of it agree with real git', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-git-'));
  t.after(() => rmTree(repo));
  g('init', '-q', '-b', 'lime/local', repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); g('-C', repo, 'add', 'a.txt'); g('-C', repo, 'commit', '-qm', 'a');
  g('-C', repo, 'checkout', '-q', '-b', 'w1/x');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n'); g('-C', repo, 'add', 'b.txt'); g('-C', repo, 'commit', '-qm', 'b');
  const tip = g('-C', repo, 'rev-parse', 'HEAD');
  assert.deepEqual(am.nodeApprovedGit(repo, ['rev-parse', 'HEAD']), { status: 0, stdout: tip + '\n', stderr: '' });
  assert.equal(am.nodeApprovedGit(repo, ['rev-parse', '--verify', 'nope']).status !== 0, true);
  assert.equal(am.git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim(), 'w1/x');
  assert.equal(am.resolveBranchTip(repo, 'w1/x'), tip);
  assert.equal(am.headOnBranch(repo, 'w1/x', tip), tip);
  assert.equal(am.patchIds(repo, 'lime/local..w1/x').length, 1);
});
