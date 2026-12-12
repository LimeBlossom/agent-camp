'use strict';

/** merge_preflight and merge accept a branch that has no worktree: preflight makes a throwaway
 *  detached worktree at the branch tip (repo node_modules linked for the tests) and removes it itself;
 *  merge fetches from the repo. Card task-20261206015830-2017. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergePreflight, mergePreflightAsync } = loadTs('src/main/mergePreflight.ts');
const { mergeBranch, CAMP_MCP_TOOLS, handleCampMcpCall } = loadTs('src/main/campTools.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const PASS = "require('node:test')('ok one', () => {});";

/** A main checkout with untracked clutter and a branch 'feat' that has NO worktree. */
function rig(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-nowt-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  put(wt, 'test/a.test.cjs', PASS);
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'tests');
  git('-C', repo, 'worktree', 'remove', '--force', wt);
  put(repo, 'concepts/unrelated.png', 'png');
  return { repo, opts: { repo, branch: 'feat', target: 'main' } };
}
const worktrees = (repo) => git('-C', repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
const check = (r, name) => r.checks.find((c) => c.name === name);

test('preflight with no worktree passes despite untracked files in the main checkout, and leaves no worktree', (t) => {
  const { repo, opts } = rig(t);
  const r = mergePreflight({ ...opts, nodeSuite: true });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.checks));
  assert.equal(check(r, 'worktree').status, 'pass');
  assert.equal(check(r, 'tests').status, 'pass');
  assert.match(check(r, 'tests').detail, /1 tests, 1 pass/);
  assert.equal(worktrees(repo).length, 1, 'the throwaway worktree is removed');
  assert.ok(fs.existsSync(path.join(repo, 'concepts/unrelated.png')), 'untracked files are untouched');
  assert.ok(!fs.lstatSync(path.join(repo, 'node_modules')).isSymbolicLink(), 'repo node_modules is the real folder');
});

test('the async preflight (the tool path) handles no worktree and cleans up', async (t) => {
  const { repo, opts } = rig(t);
  const r = await mergePreflightAsync({ ...opts, nodeSuite: true });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.checks));
  assert.equal(worktrees(repo).length, 1);
});

test('a failing run still removes the throwaway worktree', (t) => {
  const { repo, opts } = rig(t);
  const r = mergePreflight({ ...opts, testCommand: 'false' });
  assert.equal(check(r, 'tests').status, 'fail');
  assert.equal(worktrees(repo).length, 1);
});

test('an unknown branch with no worktree fails with a clear error and makes nothing', (t) => {
  const { repo, opts } = rig(t);
  const r = mergePreflight({ ...opts, branch: 'nope', skipTests: true });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /nope/);
  assert.equal(worktrees(repo).length, 1);
});

test('merge with no worktree fast-forwards from the repo itself', (t) => {
  const { repo, opts } = rig(t);
  const r = mergeBranch(opts);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.mode, 'fast-forward');
  assert.ok(fs.existsSync(path.join(repo, 'test/a.test.cjs')));
});

test('worktree is optional in both tool schemas and through the handler', (t) => {
  for (const name of ['merge', 'merge_preflight']) {
    const tool = CAMP_MCP_TOOLS.find((x) => x.name === name);
    assert.ok(!tool.inputSchema.required.includes('worktree'), name);
    assert.match(tool.inputSchema.properties.worktree.description, /omit/i);
  }
  const { opts } = rig(t);
  const res = handleCampMcpCall('merge_preflight', { ...opts, nodeSuite: true }, { hiveRoot: os.tmpdir(), agentId: 'god' });
  assert.equal(JSON.parse(res.content[0].text).verdict, 'pass');
});
