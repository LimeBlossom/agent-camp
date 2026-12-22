'use strict';

// Closing a card whose work merged deletes its merged local branch (git branch -d), so merged branches stop piling up.
// Unit half: pruneDoneCardBranches on real temp repos. Integration half: the patchTask done transition that every close uses.

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');

const { pruneDoneCardBranches } = loadTs('src/main/mergedBranchPrune.ts');
const { addPendingCleanup } = loadTs('src/main/cleanupRetry.ts');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const branches = (repo) => git(repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
function commit(dir, file) {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
}

/** A repo on lime/local with merged/doing (merged), open/work (not merged) and a worktree branch (merged). */
function fixture(t) {
  const root = makeTempDir(t, 'camp-prune-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt');
  git(repo, 'branch', 'w1/merged');
  git(repo, 'branch', 'w1/inwt');
  git(repo, 'worktree', 'add', '-q', path.join(root, 'wt'), 'w1/inwt');
  git(repo, 'switch', '-q', '-c', 'w1/unmerged');
  commit(repo, 'extra.txt');
  git(repo, 'switch', '-q', 'lime/local');
  const sha = git(repo, 'rev-parse', 'HEAD');
  const card = (branch, status = 'done') => ({ id: 'c1', status, branch, merges: [{ sha, repo, target: 'lime/local' }] });
  const run = (c, bases) => {
    const rows = [];
    pruneDoneCardBranches(c, { bases, log: (e) => rows.push(e) });
    return rows;
  };
  return { repo, sha, card, run };
}

test('a merged branch is deleted when its card is done, and the event names repo, branch and sha', (t) => {
  const f = fixture(t);
  const tip = git(f.repo, 'rev-parse', 'w1/merged');
  const rows = f.run(f.card('w1/merged'));
  assert.ok(!branches(f.repo).includes('w1/merged'));
  assert.deepEqual(rows.filter((r) => r.kind === 'branch-deleted').map((r) => [r.repo, r.branch, r.sha, r.id]), [[f.repo, 'w1/merged', tip, 'c1']]);
});

test('a branch checked out in a worktree is kept', (t) => {
  const f = fixture(t);
  const rows = f.run(f.card('w1/inwt'));
  assert.ok(branches(f.repo).includes('w1/inwt'));
  assert.match(rows[0].reason, /worktree/);
});

test('an unmerged branch is kept, so no work is lost', (t) => {
  const f = fixture(t);
  const rows = f.run(f.card('w1/unmerged'));
  assert.ok(branches(f.repo).includes('w1/unmerged'));
  assert.match(rows[0].reason, /not on lime\/local/);
});

test('the target, integration and any project base branch are kept; a missing branch does not throw', (t) => {
  const f = fixture(t);
  git(f.repo, 'branch', 'release');
  const rows = f.run({ ...f.card('lime/local'), reviewPassed: { branch: 'release' }, testsReady: { branch: 'gone' } }, { Other: 'release' });
  assert.deepEqual(branches(f.repo).filter((b) => b === 'lime/local' || b === 'release').length, 2);
  assert.equal(rows.some((r) => r.kind === 'branch-deleted'), false);
  assert.ok(rows.some((r) => r.branch === 'gone' && /no such/.test(r.reason)));
});

test('a card that is not done, or merged nothing, deletes nothing', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.run(f.card('w1/merged', 'doing')), []);
  assert.deepEqual(f.run({ id: 'c1', status: 'done', branch: 'w1/merged' }), []);
  assert.ok(branches(f.repo).includes('w1/merged'));
});

test('a card closed before its tree is removed loses the branch once the merge closeout removes the tree', (t) => {
  const root = makeTempDir(t, 'camp-prune-wt-');
  const repo = path.join(root, 'repo');
  const scratchRoot = path.join(root, 'scratch');
  const wt = path.join(scratchRoot, 'w1', 'tree');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'w1/feature', wt);
  commit(wt, 'feature.txt');
  const head = git(wt, 'rev-parse', 'HEAD');
  git(repo, 'merge', '-q', '--ff-only', 'w1/feature');
  const m = memoryHive();
  m.hive.setFfMergeDeps({ repos: { Camp: repo }, bases: { Camp: 'lime/local' } });
  m.hive.approvedMergeDeps = { cleanup: () => true, scratchRoot };
  m.write(m.root + '/tasks.json', { tasks: [{ id: 'c1', title: 'x', status: 'done', assignee: 'w1', branch: 'w1/feature', merges: [{ sha: head, repo, target: 'lime/local' }] }] });
  const rows = [];
  m.hive.appendLog = (row) => { rows.push(row); };
  m.hive.postMergeCloseout({ repo, worktree: wt, branch: 'w1/feature', target: 'lime/local', head, workerId: 'w1' }, 'auto-merge-closeout', 'c1');
  assert.ok(!fs.existsSync(wt), JSON.stringify(rows));
  assert.ok(!branches(repo).includes('w1/feature'), JSON.stringify(rows));
});

test('an in-use closeout retried later also deletes the merged branch once the tree is gone', (t) => {
  const root = makeTempDir(t, 'camp-prune-retry-');
  const repo = path.join(root, 'repo');
  const scratchRoot = path.join(root, 'scratch');
  const wt = path.join(scratchRoot, 'w1', 'tree');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'w1/feature', wt);
  commit(wt, 'feature.txt');
  const head = git(wt, 'rev-parse', 'HEAD');
  git(repo, 'merge', '-q', '--ff-only', 'w1/feature');
  const m = memoryHive();
  m.hive.setFfMergeDeps({ repos: { Camp: repo }, bases: { Camp: 'lime/local' } });
  m.hive.approvedMergeDeps = { cleanup: () => true, scratchRoot };
  const rows = [];
  m.hive.appendLog = (row) => { rows.push(row); };
  // The pending-cleanup store is a real file, so the hive root must exist on disk.
  const store = path.join(root, 'hive');
  fs.mkdirSync(store);
  m.hive.root = () => store;
  m.write(store + '/tasks.json', { tasks: [{ id: 'c1', title: 'x', status: 'done', assignee: 'w1', branch: 'w1/feature', merges: [{ sha: head, repo, target: 'lime/local' }] }] });
  addPendingCleanup(store, { id: 'c1', repo, worktree: wt, branch: 'w1/feature', target: 'lime/local', head, workerId: 'w1' }, Date.now());
  m.hive.cleanupRetryAt = 0;
  m.hive.retryInUseCleanups(Date.now());
  assert.ok(!fs.existsSync(wt), JSON.stringify(rows));
  assert.ok(rows.some((r) => r.kind === 'branch-deleted' && r.branch === 'w1/feature'), JSON.stringify(rows));
  assert.ok(!branches(repo).includes('w1/feature'), JSON.stringify(rows));
});

test('patchTask to done deletes the merged branch of the card', (t) => {
  const f = fixture(t);
  const m = memoryHive();
  m.hive.setFfMergeDeps({ repos: { Camp: f.repo }, bases: { Camp: 'lime/local' } });
  m.write(m.root + '/tasks.json', { tasks: [{ ...f.card('w1/merged', 'doing'), title: 'x', assignee: 'w1' }] });
  const rows = [];
  m.hive.appendLog = (row) => { rows.push(row); };
  assert.equal(m.hive.patchTask('c1', { status: 'done' }), true);
  assert.ok(!branches(f.repo).includes('w1/merged'), JSON.stringify(rows));
  assert.ok(rows.some((r) => r.kind === 'branch-deleted' && r.branch === 'w1/merged'));
});
