'use strict';

/**
 * hive-worktree-submodule-gitdir-broken: a worker worktree of a repo with submodules got its
 * submodule folders copied from another worktree, whose `.git` files named that worktree's
 * module gitdir; once it was pruned, `git status` died and the approved merge failed at
 * clean-tree. A new card worktree gets its own submodule gitdirs (offline, from the main
 * checkout's module store), a broken link is repaired in place, and the approved merge
 * reports a broken worker worktree on its own line without letting it stop the fast-forward.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone } = loadTs('src/main/cardClone.ts');
const { ensureSubmodules, repairRepoSubmodules } = loadTs('src/main/worktreeSubmodules.ts');
const { mergePreflight } = loadTs('src/main/mergePreflight.ts');
const { attemptApprovedMerge, mergedWorkerBody } = loadTs('src/main/approvedMerge.ts');

const BASE = 'lime/local';
const gitRaw = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=Fx', '-c', 'user.email=fx@example.com', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
const git = (cwd, ...args) => {
  const r = gitRaw(cwd, ...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
};
const statusOk = (dir) => gitRaw(dir, 'status', '--porcelain').status === 0;

/** A repo on lime/local with submodule `Assets/Lib`, whose source repo is then moved away so
 *  only the main checkout's module store can supply it (no network, as in the worker jail). */
function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-submod-')));
  t.after(() => rmTree(tmp));
  const src = path.join(tmp, 'lib-src');
  fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(src, 'lib.txt'), 'lib v1\n');
  git(src, 'add', 'lib.txt');
  git(src, 'commit', '-q', '-m', 'lib');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', BASE);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'submodule', 'add', '-q', src, 'Assets/Lib');
  git(repo, 'commit', '-q', '-m', 'base with submodule');
  fs.renameSync(src, path.join(tmp, 'lib-src-gone'));
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const req = (extra = {}) => ({
    repo, cardId: 'card-x', base: BASE, own, scratchRoots: [scratch],
    dir: path.join(own, 'repo-Fx'), branch: 'fx/card-x', ...extra
  });
  return { tmp, repo, scratch, own, req };
}

/** Worktree `donor` gets a submodule gitdir of its own; worktree `victim` receives a copy of the
 *  donor's submodule folder (its `.git` file naming the donor's gitdir), then the donor is pruned. */
async function brokenWorktree(f, { edit = true } = {}) {
  const donor = path.join(f.tmp, 'donor');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'donor', donor, BASE);
  assert.deepEqual((await ensureSubmodules(donor)).errors, []);
  const victim = path.join(f.own, 'victim');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/victim', victim, BASE);
  fs.rmSync(path.join(victim, 'Assets', 'Lib'), { recursive: true, force: true });
  fs.cpSync(path.join(donor, 'Assets', 'Lib'), path.join(victim, 'Assets', 'Lib'), { recursive: true });
  if (edit) fs.writeFileSync(path.join(victim, 'Assets', 'Lib', 'local-edit.txt'), 'keep me\n');
  rmTree(donor);
  git(f.repo, 'worktree', 'prune');
  rmTree(path.join(f.repo, '.git', 'worktrees', 'donor'));
  assert.equal(statusOk(victim), false, 'fixture: git status dies in the victim');
  return victim;
}

test('a new card worktree of a repo with a submodule passes git status, offline', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.ok(statusOk(got.cwd), gitRaw(got.cwd, 'status').stderr);
  assert.equal(git(got.cwd, 'status', '--porcelain'), '', 'clean, submodule at its pinned commit');
  const sub = path.join(got.cwd, 'Assets', 'Lib');
  assert.equal(fs.readFileSync(path.join(sub, 'lib.txt'), 'utf8'), 'lib v1\n');
  const gitdir = git(sub, 'rev-parse', '--absolute-git-dir');
  assert.ok(gitdir.startsWith(git(got.cwd, 'rev-parse', '--absolute-git-dir') + path.sep), `own module gitdir, got ${gitdir}`);
});

test('ensureSubmodules relinks a submodule copied from a pruned worktree and keeps its files', async (t) => {
  const f = fixture(t);
  const victim = await brokenWorktree(f);
  const r = await ensureSubmodules(victim);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.fixed.map((x) => [x.path, x.action]), [['Assets/Lib', 'repaired']]);
  assert.ok(statusOk(victim));
  assert.equal(fs.readFileSync(path.join(victim, 'Assets', 'Lib', 'local-edit.txt'), 'utf8'), 'keep me\n');
  assert.match(git(path.join(victim, 'Assets', 'Lib'), 'status', '--porcelain'), /local-edit\.txt/);
  assert.deepEqual((await ensureSubmodules(victim)).fixed, [], 'a second run finds nothing to do');
});

test('the doctor repairs every broken worktree of a repo and lists them', async (t) => {
  const f = fixture(t);
  const victim = await brokenWorktree(f);
  const out = await repairRepoSubmodules(f.repo);
  assert.deepEqual(out.map((r) => [r.worktree, r.fixed.map((x) => x.path)]), [[victim, ['Assets/Lib']]]);
  assert.deepEqual(await repairRepoSubmodules(f.repo), []);
});

test('the doctor with under touches only worktrees inside that folder', async (t) => {
  const f = fixture(t);
  const victim = await brokenWorktree(f);
  assert.deepEqual(await repairRepoSubmodules(f.repo, path.join(f.tmp, 'elsewhere')), []);
  assert.equal(statusOk(victim), false, 'left alone');
  assert.equal((await repairRepoSubmodules(f.repo, f.own)).length, 1);
});

test('a card spawn into an agent worktree with a broken submodule repairs it instead of refusing', async (t) => {
  const f = fixture(t);
  const victim = await brokenWorktree(f, { edit: false });
  const got = await ensureCardClone(f.req({ dir: victim, branch: 'fx/victim', cardId: 'victim' }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.ok(statusOk(victim));
});

/** A worker worktree with a broken submodule, one commit ahead of the target on its branch. */
async function brokenWorker(f) {
  const victim = await brokenWorktree(f);
  fs.writeFileSync(path.join(victim, 'feature.txt'), 'feature\n');
  git(victim, 'add', 'feature.txt');
  git(victim, 'commit', '-q', '-m', 'feature');
  return victim;
}

test('merge_preflight reports a broken worker worktree as its own check, not as clean-tree', async (t) => {
  const f = fixture(t);
  const victim = await brokenWorker(f);
  const r = mergePreflight({ repo: f.repo, worktree: victim, branch: 'fx/victim', target: BASE, skipTests: true });
  const by = Object.fromEntries(r.checks.map((c) => [c.name, c]));
  assert.equal(by['clean-tree'].status, 'pass', by['clean-tree'].detail);
  assert.equal(by.worktree.status, 'fail');
  assert.match(by.worktree.detail, /broken/);
  assert.match(by.worktree.detail, /Assets\/Lib/);
  assert.equal(by['fast-forward'].status, 'pass', by['fast-forward'].detail);
  assert.equal(r.ok, false, 'the Boss tool still fails on it');
});

test('an approved merge fast-forwards past a broken worker worktree and names it in the worker mail', async (t) => {
  const f = fixture(t);
  const victim = await brokenWorker(f);
  const tip = git(victim, 'rev-parse', 'HEAD');
  const action = { type: 'merge', repo: f.repo, worktree: victim, branch: 'fx/victim', target: BASE, head: tip };
  const a = attemptApprovedMerge(action);
  assert.equal(a.kind, 'merged', JSON.stringify(a));
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), tip);
  assert.equal(a.worktreeProblem?.broken, true);
  assert.match(a.worktreeProblem.detail, /broken/);
  const body = mergedWorkerBody({ id: 'c' }, action, 'good', a.head, undefined, a.worktreeProblem);
  assert.match(body, /broken/);
  assert.match(body, /worktree-submodule-doctor/);
});
