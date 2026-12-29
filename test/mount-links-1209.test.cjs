'use strict';

// Card 1209: untracked paid-pack mount symlinks (gitignore patterns end in a slash, so they miss links) are not dirt.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { isMountLink, withoutMountLinks } = loadTs('src/main/mountLinks.ts');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

function fx(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mountlinks-'));
  t.after(() => rmTree(root));
  const wt = path.join(root, 'wt');
  const main = path.join(root, 'main', 'Assets', 'Dreamteck');
  fs.mkdirSync(path.join(wt, 'Assets'), { recursive: true });
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(wt, '.gitignore'), 'Assets/Dreamteck/\n');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'a');
  git(wt, 'init', '-q'); git(wt, 'add', '-A'); git(wt, 'commit', '-qm', 'i');
  fs.symlinkSync(main, path.join(wt, 'Assets', 'Dreamteck'), 'dir');
  return { wt, rows: () => git(wt, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean) };
}

test('mounted packs alone leave the worktree clean', (t) => {
  const f = fx(t);
  assert.deepEqual(f.rows(), ['?? Assets/Dreamteck'], 'git does list the link');
  assert.deepEqual(withoutMountLinks(f.wt, f.rows()), []);
});

test('a real untracked file or folder next to the mounts still counts', (t) => {
  const f = fx(t);
  fs.writeFileSync(path.join(f.wt, 'stray.txt'), 'x');
  fs.mkdirSync(path.join(f.wt, 'Assets', 'Real'));
  fs.writeFileSync(path.join(f.wt, 'Assets', 'Real', 'f'), 'x');
  assert.deepEqual(withoutMountLinks(f.wt, f.rows()).sort(), ['?? Assets/Real/f', '?? stray.txt']);
});

test('a link into the worktree, or a modified tracked row, is not a mount', (t) => {
  const f = fx(t);
  fs.symlinkSync('a.txt', path.join(f.wt, 'rel'));
  fs.symlinkSync(path.join(f.wt, 'a.txt'), path.join(f.wt, 'inner'));
  assert.equal(isMountLink(f.wt, 'rel'), false);
  assert.equal(isMountLink(f.wt, 'inner'), false);
  assert.deepEqual(withoutMountLinks(f.wt, [' M a.txt']), [' M a.txt']);
});

test('mounts with a space or non-ASCII name (git C-quotes them) are ignored', (t) => {
  const f = fx(t);
  const main = path.dirname(f.wt);
  for (const n of ['Pack With Space', 'D\u00e9amteck', 'Q"uote', 'Pack \u{1F600} Space']) {
    fs.mkdirSync(path.join(main, 'src-' + n), { recursive: true });
    fs.symlinkSync(path.join(main, 'src-' + n), path.join(f.wt, n), 'dir');
  }
  const rows = f.rows();
  assert.ok(rows.some((r) => r.startsWith('?? "')), 'git quotes: ' + rows.join('|'));
  assert.deepEqual(withoutMountLinks(f.wt, rows), []);
  fs.writeFileSync(path.join(f.wt, 'Real File.txt'), 'x');
  assert.equal(withoutMountLinks(f.wt, f.rows()).length, 1);
});

// Call sites: these fail if the filter is removed from cardClone.
const cc = loadTs('src/main/cardClone.ts');

test('dirtyCount/dirtyFiles ignore mounts but count a real stray file', async (t) => {
  const f = fx(t);
  assert.equal(await cc.dirtyCount(f.wt), 0);
  assert.deepEqual(await cc.dirtyFiles(f.wt), []);
  fs.writeFileSync(path.join(f.wt, 'stray.txt'), 'x');
  assert.equal(await cc.dirtyCount(f.wt), 1);
  assert.deepEqual(await cc.dirtyFiles(f.wt), ['?? stray.txt']);
});

test('indexIsTarget holds with a mount link present, and not with a real untracked file', async (t) => {
  const f = fx(t);
  assert.equal(await cc.indexIsTarget(f.wt, 'HEAD'), true);
  fs.writeFileSync(path.join(f.wt, 'stray.txt'), 'x');
  assert.equal(await cc.indexIsTarget(f.wt, 'HEAD'), false);
});

test('a quoted name with a space and an astral character decodes byte-exact', () => {
  const { unquotePath } = loadTs('src/main/mountLinks.ts');
  assert.equal(unquotePath('"a \u{1F600} b"'), 'a \u{1F600} b');
  assert.equal(unquotePath('"a \\360\\237\\230\\200 \\"q\\" b"'), 'a \u{1F600} "q" b');
});

test('dirtyPaths (finish_card) ignores mounts but lists a real stray file', (t) => {
  const f = fx(t);
  const { dirtyPaths } = loadTs('src/main/cardRepoWork.ts');
  assert.deepEqual(dirtyPaths(f.wt), []);
  fs.writeFileSync(path.join(f.wt, 'stray.txt'), 'x');
  assert.deepEqual(dirtyPaths(f.wt), ['stray.txt']);
});

test('liftDirtyWaits lifts a wait on a worktree that holds only mounts, keeps one with a stray file', async (t) => {
  const f = fx(t);
  const { liftDirtyWaits } = loadTs('src/main/hiveContext.ts');
  const patched = [];
  const self = { tasks: () => ({ tasks: [{ id: 'c1', status: 'doing', dirtyWorktreeWait: { path: f.wt } }] }), patchTask: (id, p) => patched.push([id, p]) };
  await liftDirtyWaits.call(self);
  assert.deepEqual(patched, [['c1', { dirtyWorktreeWait: undefined }]]);
  patched.length = 0;
  fs.writeFileSync(path.join(f.wt, 'stray.txt'), 'x');
  await liftDirtyWaits.call(self);
  assert.deepEqual(patched, []);
});

test('recycleFolder takes an idle worktree whose only change is a mount link', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-recycle-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'Repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'Assets/Dreamteck/\n');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'i');
  const scratch = path.join(root, 'scratch');
  const cand = path.join(scratch, 'agentB', cc.cloneFolder(repo, 'old'));
  fs.mkdirSync(path.dirname(cand), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '--detach', cand, 'main');
  const src = path.join(root, 'packs', 'Dreamteck');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(path.join(cand, 'Assets'));
  fs.symlinkSync(src, path.join(cand, 'Assets', 'Dreamteck'), 'dir');
  const own = path.join(scratch, 'agentA');
  fs.mkdirSync(own, { recursive: true });
  const dir = path.join(own, cc.cloneFolder(repo, 'new'));
  const o = { repo, cardId: 'new', base: 'main', own, scratchRoots: [scratch], dir, liveHolder: () => null };
  const list = git(repo, 'worktree', 'list', '--porcelain');
  await cc.recycleFolder(o, list, fs.realpathSync(repo));
  assert.ok(fs.existsSync(dir), 'the idle mount-only worktree was moved to the card folder');
  assert.ok(!fs.existsSync(cand));
});
