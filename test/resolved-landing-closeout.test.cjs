'use strict';

// A card the gate resolved a conflict for: the accepted head A landed as B, recorded as {sha: B, source: A}. The worktree
// closeout compared the tip with B only, so it kept the tree as "its tip moved after the merge" (12-24, bef21bc9/ff81e49b).

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');

const { readPendingCleanups } = loadTs('src/main/cleanupRetry.ts');

const TARGET = 'lime/local';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function commit(dir, file, text = file) {
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A is on the worker branch in its tree; B, the resolved landing with other content, is on the target. */
function resolvedLanding(t, { handoff = false } = {}) {
  const root = makeTempDir(t, 'camp-resolved-closeout-');
  const repo = path.join(root, 'repo');
  const scratchRoot = path.join(root, 'scratch');
  const wt = path.join(scratchRoot, 'w1', 'tree');
  const testsWt = path.join(scratchRoot, 'w2', 'tests');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', TARGET);
  commit(repo, 'base.txt');
  let testsHead = null;
  if (handoff) {
    fs.mkdirSync(path.dirname(testsWt), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'w2/tests', testsWt);
    testsHead = commit(testsWt, 'tests.txt');
  }
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'w1/feature', wt);
  if (handoff) git(wt, 'cherry-pick', testsHead);
  const source = commit(wt, 'feature.txt');
  commit(repo, 'other.txt');
  // The resolution changes the content of every branch commit, so no patch id on the target matches.
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'resolved\n');
  if (handoff) fs.writeFileSync(path.join(repo, 'tests.txt'), 'resolved\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'feature, resolved onto the target');
  const landed = git(repo, 'rev-parse', 'HEAD');

  const m = memoryHive();
  m.hive.setFfMergeDeps({ repos: { Camp: repo }, bases: { Camp: TARGET } });
  m.hive.approvedMergeDeps = { cleanup: () => true, scratchRoot };
  const rows = [];
  m.hive.appendLog = (row) => { rows.push(row); };
  // The pending-cleanup store is a real file, so the hive root must exist on disk.
  const store = path.join(root, 'hive');
  fs.mkdirSync(store);
  m.hive.root = () => store;
  const card = {
    id: 'c1', title: 'x', status: 'done', assignee: 'w1', branch: 'w1/feature',
    merges: [{ sha: landed, repo, target: TARGET, source }],
    ...(handoff ? { testsReady: { worktree: testsWt, branch: 'w2/tests' } } : {})
  };
  m.write(store + '/tasks.json', { tasks: [card] });
  const closeout = (over = {}) => m.hive.postMergeCloseout(
    { repo, worktree: wt, branch: 'w1/feature', target: TARGET, head: landed, source, review: false, workerId: 'w1', ...over },
    'auto-merge-closeout', 'c1');
  return { repo, wt, testsWt, source, landed, store, m, rows, closeout };
}

test('a tree whose tip is the recorded source of the landed commit is removed', (t) => {
  const f = resolvedLanding(t);
  const result = f.closeout();
  assert.equal(result.removed, true, result.reason);
  assert.ok(!fs.existsSync(f.wt));
});

test('a commit added after the merge keeps the tree', (t) => {
  const f = resolvedLanding(t);
  commit(f.wt, 'later.txt');
  const result = f.closeout();
  assert.equal(result.removed, false);
  assert.match(result.reason, /tip moved after the merge/);
  assert.ok(fs.existsSync(f.wt));
});

test('a picked closeout removes a tree at the head the harness landed, though no patch id matches', (t) => {
  const f = resolvedLanding(t);
  const result = f.closeout({ picked: true });
  assert.equal(result.removed, true, result.reason);
  assert.doesNotMatch(result.reason, /patch id/);
  assert.ok(!fs.existsSync(f.wt));
});

test('a picked closeout keeps a tree with a commit added after the merge', (t) => {
  const f = resolvedLanding(t);
  commit(f.wt, 'later.txt');
  const result = f.closeout({ picked: true });
  assert.equal(result.removed, false);
  assert.match(result.reason, /commits not landed/);
  assert.ok(fs.existsSync(f.wt));
});

test('a picked closeout keeps a tree with an uncommitted file', (t) => {
  const f = resolvedLanding(t);
  fs.writeFileSync(path.join(f.wt, 'loose.txt'), 'loose');
  const result = f.closeout({ picked: true });
  assert.equal(result.removed, false);
  assert.match(result.reason, /uncommitted or untracked/);
  assert.ok(fs.existsSync(f.wt));
});

test('a recorded source keeps the tree while the landed commit is not on the target', (t) => {
  const f = resolvedLanding(t);
  git(f.repo, 'reset', '-q', '--hard', 'HEAD~1');
  const result = f.closeout();
  assert.equal(result.removed, false);
  assert.match(result.reason, /not merged into lime\/local/);
  assert.ok(fs.existsSync(f.wt));
});

test('the retry of an in-use tree still knows the recorded source', (t) => {
  const f = resolvedLanding(t);
  f.m.hive.registry = () => ({ agents: { w1: { cwd: f.wt } } });
  assert.equal(f.closeout().inUse, true);
  assert.equal(readPendingCleanups(f.store)[0].source, f.source);
  f.m.hive.registry = () => ({ agents: {} });
  f.m.hive.cleanupRetryAt = 0;
  f.m.hive.retryInUseCleanups(Date.now());
  assert.ok(!fs.existsSync(f.wt), JSON.stringify(f.rows));
});

test('the tests-first handoff tree of a resolved landing is removed too', (t) => {
  const f = resolvedLanding(t, { handoff: true });
  f.closeout();
  assert.ok(!fs.existsSync(f.wt), JSON.stringify(f.rows));
  assert.ok(!fs.existsSync(f.testsWt), JSON.stringify(f.rows));
});

test('a handoff branch with a commit the source never had keeps its tree', (t) => {
  const f = resolvedLanding(t, { handoff: true });
  commit(f.testsWt, 'more-tests.txt');
  f.closeout();
  assert.ok(!fs.existsSync(f.wt));
  assert.ok(fs.existsSync(f.testsWt), JSON.stringify(f.rows));
});
