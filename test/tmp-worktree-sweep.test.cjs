'use strict';

// A Camp killed mid-step leaves its throwaway detached worktree in the temp folder. The sweep decides by owner
// liveness (the owner campTempDir puts in the folder's name), never by age: a dead owner's folder goes at any age, a live owner's stays.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { sweepTmpWorktrees } = loadTs('src/main/tmpWorktreeSweep.ts');
const { campTempDir, campTempPrefix, parseCampTempName, processStartTime, thisOwner } = loadTs('src/main/campTempDir.ts');

// No OS hands out this pid (Linux caps pids at 2^22), so it stays dead for the whole test.
const DEAD_PID = 2 ** 31 - 2;

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function age(p, ms) {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(p, when, when);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-sweep-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(repo);
  fs.mkdirSync(tmp);
  git(repo, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'base');
  /** A scratch folder named `name` with a detached worktree at <name>/<leaf> (leaf '' means the folder itself).
   *  With `owner` the folder is named for that owner and `kind`, and `name` is only its random suffix. */
  const leak = (name, leaf, { owner, kind = 'rebase', mtimeAgeMs = 0 } = {}) => {
    const scratch = path.join(tmp, owner ? campTempPrefix(kind, owner) + name : name);
    const tree = leaf ? path.join(scratch, leaf) : scratch;
    if (leaf) { fs.mkdirSync(scratch); git(repo, 'worktree', 'add', '-q', '--detach', tree, 'HEAD'); } else git(repo, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
    if (mtimeAgeMs) for (const p of leaf ? [tree, scratch] : [scratch]) age(p, mtimeAgeMs);
    return { scratch, tree };
  };
  return { root, repo, tmp, leak };
}

const sweep = (f, extra = {}) => {
  const events = [];
  const report = sweepTmpWorktrees({ tmp: f.tmp, log: (e) => events.push(e), ...extra });
  return { report, events };
};
const dead = { pid: DEAD_PID, start: '1', pidns: null };
const mine = () => thisOwner();
const named = (kind, owner, suffix = 'abc123') => campTempPrefix(kind, owner) + suffix;
const YEAR = 365 * 86_400_000;

test('a dead owner\'s folder goes at any age, even a young one: the worktree is removed through its repo, the repo pruned, each removal logged', (t) => {
  const f = fixture(t);
  const young = f.leak('aaaaaa', 'snapshot', { owner: dead, kind: 'merge-suite' });
  const old = f.leak('bbbbbb', 'tree', { owner: dead, kind: 'gate-conflict', mtimeAgeMs: YEAR });
  assert.match(git(f.repo, 'worktree', 'list'), /camp-tmp-merge-suite-\d+\.1\.x-aaaaaa/);
  const { report, events } = sweep(f);
  assert.equal(fs.existsSync(young.scratch), false);
  assert.equal(fs.existsSync(old.scratch), false);
  assert.equal(git(f.repo, 'worktree', 'list').split('\n').length, 1, 'the repo no longer lists them');
  assert.equal(report.removed.length, 2);
  assert.deepEqual(events.map((e) => e.kind), ['tmp-worktree-removed', 'tmp-worktree-removed']);
  assert.equal(events[0].head, git(f.repo, 'rev-parse', 'HEAD'));
});

test('a live owner\'s folder stays at any age', (t) => {
  const f = fixture(t);
  const a = f.leak('liveee', 'snapshot', { owner: mine(), kind: 'merge-suite', mtimeAgeMs: YEAR });
  const { report } = sweep(f);
  assert.equal(fs.existsSync(a.tree), true);
  assert.equal(report.removed.length, 0);
});

test('a reused pid is not a live owner: same pid, different start time', (t) => {
  const f = fixture(t);
  const a = f.leak('reused', 'tree', { owner: { ...mine(), start: String(Number(processStartTime(process.pid)) + 1) } });
  sweep(f);
  assert.equal(fs.existsSync(a.scratch), false);
});

test('a folder made by campTempDir is the owner\'s, so the sweep leaves it; once the owner is gone it is cleared', (t) => {
  const f = fixture(t);
  const dir = campTempDir('rebase', f.tmp);
  git(f.repo, 'worktree', 'add', '-q', '--detach', path.join(dir, 'tree'), 'HEAD');
  sweep(f);
  assert.equal(fs.existsSync(path.join(dir, 'tree')), true, 'this process is alive');
  const gone = path.join(f.tmp, named('rebase', dead));
  fs.renameSync(dir, gone);
  git(f.repo, 'worktree', 'repair', path.join(gone, 'tree'));
  sweep(f);
  assert.equal(fs.existsSync(dir), false);
});

test('a dead owner\'s folder is cleared even when it holds no worktree', (t) => {
  const f = fixture(t);
  const plain = path.join(f.tmp, named('public-sync', dead));
  fs.mkdirSync(path.join(plain, 'export'), { recursive: true });
  const { events } = sweep(f);
  assert.equal(fs.existsSync(plain), false);
  assert.equal(events.length, 1);
});

test('an unmarked folder with a legacy prefix is removed with no clock: young, and no process inside it', (t) => {
  const f = fixture(t);
  const a = f.leak('camp-merge-suite-legacy', 'snapshot');
  const b = f.leak('camp-approved-123-bbbb', '');
  sweep(f);
  assert.equal(fs.existsSync(a.scratch), false);
  assert.equal(fs.existsSync(b.scratch), false);
  assert.equal(git(f.repo, 'worktree', 'list').split('\n').length, 1);
});

test('an unmarked legacy folder stays while a live process has its cwd inside it, and goes once that process ends', async (t) => {
  const f = fixture(t);
  const a = f.leak('camp-gate-carry-held', 'tree', { mtimeAgeMs: YEAR });
  const holder = spawn('sleep', ['60'], { cwd: path.join(a.tree, 'a.txt', '..'), stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((r) => holder.once('spawn', r));
  sweep(f);
  assert.equal(fs.existsSync(a.tree), true, 'a process sits in it');
  holder.kill('SIGKILL');
  await new Promise((r) => holder.once('exit', r));
  sweep(f);
  assert.equal(fs.existsSync(a.scratch), false);
});

test('where the process table cannot be read, an unmarked folder is left alone but a dead owner\'s is still cleared', (t) => {
  const f = fixture(t);
  const legacy = f.leak('camp-rebase-legacy', 'tree');
  const marked = f.leak('deadee', 'tree', { owner: dead });
  sweep(f, { cwds: null });
  assert.equal(fs.existsSync(legacy.tree), true);
  assert.equal(fs.existsSync(marked.scratch), false);
});

test('leaves an unknown prefix, a camp-tmp folder with a process inside, a skipped folder and a legacy non-worktree alone', (t) => {
  const f = fixture(t);
  const other = f.leak('someone-elses-', 'tree', { mtimeAgeMs: YEAR });
  const unmarked = f.leak('camp-tmp-rebase-nomarker', 'tree', { mtimeAgeMs: YEAR });
  const skipped = f.leak('skippd', 'tree', { owner: dead, kind: 'gate-carry' });
  const plain = path.join(f.tmp, 'camp-merge-suite-plain');
  fs.mkdirSync(path.join(plain, 'snapshot'), { recursive: true });
  sweep(f, { skip: new Set([skipped.scratch]), cwds: [fs.realpathSync(unmarked.tree)] });
  for (const p of [other.scratch, unmarked.scratch, skipped.scratch, plain]) assert.equal(fs.existsSync(p), true, p);
});

test('never follows a symlink out of the temp folder', (t) => {
  const f = fixture(t);
  const outside = f.leak('outside-', 'tree');
  fs.symlinkSync(outside.scratch, path.join(f.tmp, 'camp-tmp-rebase-link'));
  const inner = path.join(f.tmp, named('merge-suite', dead));
  fs.mkdirSync(inner);
  fs.symlinkSync(outside.tree, path.join(inner, 'snapshot'));
  sweep(f);
  assert.equal(fs.existsSync(path.join(outside.tree, '.git')), true, 'the linked worktree is untouched');
  assert.equal(fs.existsSync(path.join(f.tmp, 'camp-tmp-rebase-link')), true, 'the symlink itself is left');
});

test('a folder whose repo is gone is still cleared', (t) => {
  const f = fixture(t);
  const a = f.leak('gonexx', 'snapshot', { owner: dead, kind: 'preflight-wt' });
  fs.renameSync(f.repo, f.repo + '-moved');
  sweep(f);
  assert.equal(fs.existsSync(a.scratch), false);
});

test('a dry run removes nothing', (t) => {
  const f = fixture(t);
  const a = f.leak('dryrun', 'snapshot', { owner: dead, kind: 'merge-suite' });
  const { report } = sweep(f, { dryRun: true });
  assert.equal(report.removed.length, 1);
  assert.equal(fs.existsSync(a.tree), true);
});

test('a camp-tmp folder named for a dead owner is swept with no marker file, and one named for a live owner is not', (t) => {
  const f = fixture(t);
  const deadDir = path.join(f.tmp, `camp-tmp-rebase-${DEAD_PID}.1.x-aaaaaa`);
  const liveDir = path.join(f.tmp, `camp-tmp-rebase-${process.pid}.${processStartTime(process.pid)}.x-bbbbbb`);
  for (const d of [deadDir, liveDir]) fs.mkdirSync(path.join(d, 'tree'), { recursive: true });
  assert.deepEqual(fs.readdirSync(deadDir), ['tree'], 'no marker file anywhere');
  sweep(f);
  assert.equal(fs.existsSync(deadDir), false);
  assert.equal(fs.existsSync(liveDir), true);
});

test('a test file root is swept once the test process in its name is gone, and only then', (t) => {
  const f = fixture(t);
  const root = (pid) => { const d = path.join(f.tmp, `_${pid.toString(36)}-Ab3dE9`); fs.mkdirSync(path.join(d, 'x'), { recursive: true }); return d; };
  const gone = root(4194304), live = root(process.pid);
  sweep(f, { dryRun: true });
  assert.equal(fs.existsSync(gone), true, 'a dry run removes nothing');
  sweep(f);
  assert.equal(fs.existsSync(gone), false);
  assert.equal(fs.existsSync(live), true);
});

test('a kind with hyphens and digits parses back, and a kind that could spoof the owner is refused', () => {
  const o = { pid: 4242, start: '99', pidns: '4026531836' };
  for (const kind of ['rebase', 'preflight-wt', 'red-on-base', 'gate-2-x', 'a1']) {
    assert.deepEqual(parseCampTempName(campTempPrefix(kind, o) + 'Ab3dE9'), { kind, owner: o }, kind);
  }
  assert.deepEqual(parseCampTempName(campTempPrefix('x', { pid: 7, start: null, pidns: null }) + 'Ab3dE9').owner, { pid: 7, start: null, pidns: null });
  for (const kind of ['', 'a.b', 'a-1.2.3', 'A', '-a', 'a-', 'a--b', 'a/b']) assert.throws(() => campTempPrefix(kind, o), /kind/, JSON.stringify(kind));
  for (const bad of ['camp-tmp-rebase-1.2.3', 'camp-tmp-rebase-x.2.3-Ab3dE9', 'camp-tmp-rebase-1.2.3-Ab3dE9x', 'camp-tmp--1.2.3-Ab3dE9', 'xcamp-tmp-a-1.2.3-Ab3dE9']) {
    assert.equal(parseCampTempName(bad), null, bad);
  }
});
