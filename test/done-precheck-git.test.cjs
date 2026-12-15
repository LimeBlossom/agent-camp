'use strict';

// runDonePrecheck against real git: the branch is rebased onto the moved target in a throwaway worktree, a conflict and a
// red changed test are refused, a green one is evidence, and the worker's branch and worktree are left as they were.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runDonePrecheck } = loadTs('src/main/donePrecheck.ts');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
const TEST_USING_VALUE = "const test = require('node:test'); const assert = require('node:assert/strict'); test('value', () => { assert.equal(require('../value.cjs'), 1); });";

/** main holds value.cjs = 1; the worker branch adds test/v.test.cjs (passes against 1); each case then moves main. */
function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-precheck-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, 'value.cjs', 'module.exports = 1;\n');
  put(repo, 'shared.txt', 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'checkout', '-qb', 'worker/x');
  put(repo, 'test/v.test.cjs', TEST_USING_VALUE);
  put(repo, 'shared.txt', 'branch\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'worker');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  const job = () => ({ repo, branch: 'worker/x', head, target: 'main', targetHead: git(repo, 'rev-parse', 'main'), lane: 'camp' });
  return { repo, head, job };
}

test('a target that moved without touching the branch is clean and the changed test is green evidence', async (t) => {
  const f = floor(t);
  put(f.repo, 'other.txt', 'x\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'unrelated');
  const v = await runDonePrecheck(f.job());
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /rebased clean onto main/);
  assert.match(v.evidence, /# tests 1 # pass 1 # fail 0/);
  assert.equal(git(f.repo, 'rev-parse', 'worker/x'), f.head, 'the worker branch is untouched');
  assert.doesNotMatch(git(f.repo, 'worktree', 'list'), /\/done-precheck-/, 'the throwaway worktree is gone');
});

test('a conflict with the target refuses and names the file', async (t) => {
  const f = floor(t);
  put(f.repo, 'shared.txt', 'main\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'conflicting');
  const v = await runDonePrecheck(f.job());
  assert.match(v.refusal, /does not rebase cleanly onto main/);
  assert.match(v.refusal, /- shared\.txt/);
  assert.equal(git(f.repo, 'rev-parse', 'worker/x'), f.head);
  assert.doesNotMatch(git(f.repo, 'worktree', 'list'), /\/done-precheck-/);
});

test('a changed test that passes on the branch tip but fails after the rebase is refused with its output', async (t) => {
  const f = floor(t);
  put(f.repo, 'value.cjs', 'module.exports = 2;\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'target changes value');
  const v = await runDonePrecheck(f.job());
  assert.match(v.refusal, /fails its own changed tests \(test\/v\.test\.cjs\)/);
  assert.match(v.refusal, /not ok/);
  assert.match(v.refusal, /# fail 1/);
});

test('the rebase-only lane never runs the tests', async (t) => {
  const f = floor(t);
  put(f.repo, 'value.cjs', 'module.exports = 2;\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'target changes value');
  const v = await runDonePrecheck({ ...f.job(), lane: 'rebase-only' });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /tests not run on this lane/);
});
