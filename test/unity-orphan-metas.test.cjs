'use strict';
// Stays real-git because the orphan-meta judgement depends on real git ls-files, worktree and gitignore semantics; the in-memory half is unity-asset-mounts-unit (the GravityTactics layout case has no unit twin).

// GravityTactics tracks only the .meta files of its asset packs; the payload is gitignored and reaches a
// worker checkout only through the broker's gitignored-asset mounts. When nothing mounted it, Unity found
// 12939 tracked .meta files with no asset, logged "A meta data file (.meta) exists but its asset ... can't
// be found" for each, and deleted them all (glow-jump-kb, 2026-12-12 00:31 CST). The broker now refuses a
// run whose checkout has such orphan metas, before Unity can delete them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { orphanMetas, orphanMetaReason } = loadTs('src/main/unityBroker.ts');

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
function withFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });

/** A repo laid out like GravityTactics: the pack's folder metas and asset metas tracked, its payload gitignored. */
function packRepo(t) {
  const dir = tmp('orphan-meta-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withFiles(dir, {
    '.gitignore': 'Assets/Pack/**/*.png\nAssets/Pack/**/*.mat\n',
    'Assets/Pack.meta': 'guid: 1\n',
    'Assets/Pack/Textures.meta': 'guid: 2\n',
    'Assets/Pack/Textures/a.png.meta': 'guid: 3\n',
    'Assets/Pack/Textures/a.png': 'png',
    'Assets/Pack/Materials.meta': 'guid: 4\n',
    'Assets/Pack/Materials/m.mat.meta': 'guid: 5\n',
    'Assets/Pack/Materials/m.mat': 'mat',
    'Assets/Own/x.cs': 'class X {}',
    'Assets/Own/x.cs.meta': 'guid: 6\n',
    'Tools/notUnity.txt.meta': 'guid: 7\n'
  });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'pack');
  return dir;
}

test('a checkout with every asset present has no orphan metas', (t) => {
  const repo = packRepo(t);
  assert.deepEqual(orphanMetas(repo, []), []);
  assert.equal(orphanMetaReason(repo, []), null);
});

test('a worker checkout without the gitignored payload lists each tracked meta whose asset is missing', (t) => {
  const repo = packRepo(t);
  fs.rmSync(path.join(repo, 'Assets/Pack/Textures/a.png'));
  fs.rmSync(path.join(repo, 'Assets/Pack/Materials/m.mat'));
  assert.deepEqual(orphanMetas(repo, []).sort(), ['Assets/Pack/Materials/m.mat.meta', 'Assets/Pack/Textures/a.png.meta']);
  const why = orphanMetaReason(repo, []);
  assert.match(why, /2 tracked \.meta files/);
  assert.match(why, /Assets\/Pack\/(Materials\/m\.mat|Textures\/a\.png)\.meta/);
  assert.match(why, /Unity deletes/);
});

test('a folder meta counts its folder as the asset, and metas outside Assets and Packages are not Unity\'s', (t) => {
  const repo = packRepo(t);
  fs.rmSync(path.join(repo, 'Assets/Pack/Materials'), { recursive: true });
  assert.deepEqual(orphanMetas(repo, []), ['Assets/Pack/Materials.meta', 'Assets/Pack/Materials/m.mat.meta']);
});

test('an asset a mount gives the run is not an orphan', (t) => {
  const repo = packRepo(t);
  fs.rmSync(path.join(repo, 'Assets/Pack/Textures/a.png'));
  fs.rmSync(path.join(repo, 'Assets/Pack/Materials'), { recursive: true });
  const main = withFiles(tmp('orphan-main-'), { 'Assets/Pack/Textures/a.png': 'png', 'Assets/Pack/Materials/m.mat': 'mat' });
  t.after(() => fs.rmSync(main, { recursive: true, force: true }));
  const mounts = [
    { src: path.join(main, 'Assets/Pack/Textures/a.png'), dst: path.join(repo, 'Assets/Pack/Textures/a.png'), file: true },
    { src: path.join(main, 'Assets/Pack/Materials'), dst: path.join(repo, 'Assets/Pack/Materials') }
  ];
  assert.deepEqual(orphanMetas(repo, mounts), []);
  assert.deepEqual(orphanMetas(repo, mounts.slice(1)), ['Assets/Pack/Textures/a.png.meta']);
});

test('a project that is not a git checkout is not judged', (t) => {
  const dir = withFiles(tmp('orphan-nogit-'), { 'Assets/a.png.meta': 'guid: 1\n' });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(orphanMetas(dir, []), []);
});

// Card 1484: the GravityTactics layout exactly. Its .gitignore ignores a pack's contents (Assets/X/**) and
// re-includes its folders (!/Assets/X/**/), so a worktree holds the pack's folders and every tracked meta but
// no asset. The worktree that lost 12939 metas (GravityTactics-5887, 12-12 19:46 CST) kept only folder metas.
test('a GravityTactics-style worktree (pack contents ignored, folders re-included) lists every asset meta and no folder meta', (t) => {
  const main = tmp('orphan-gt-main-');
  t.after(() => fs.rmSync(main, { recursive: true, force: true }));
  withFiles(main, {
    '.gitignore': 'Assets/Layer Lab/**\n!/Assets/Layer Lab/**/\n!*.meta\n',
    'Assets/Layer Lab.meta': 'guid: 1\n',
    'Assets/Layer Lab/GUI.meta': 'guid: 2\n',
    'Assets/Layer Lab/GUI/a.png': 'png',
    'Assets/Layer Lab/GUI/a.png.meta': 'guid: 3\n',
    'Assets/Layer Lab/GUI/Prefabs.meta': 'guid: 4\n',
    'Assets/Layer Lab/GUI/Prefabs/b.prefab': 'prefab',
    'Assets/Layer Lab/GUI/Prefabs/b.prefab.meta': 'guid: 5\n'
  });
  git(main, 'init', '-q');
  git(main, 'add', '-A');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'metas only');
  assert.equal(git(main, 'ls-files', '--', '*.png', '*.prefab'), '', 'the payload is untracked, as in GravityTactics');
  const wt = path.join(tmp('orphan-gt-wt-'), 'wt');
  t.after(() => fs.rmSync(path.dirname(wt), { recursive: true, force: true }));
  git(main, 'worktree', 'add', '-q', '--detach', wt);
  assert.equal(fs.existsSync(path.join(wt, 'Assets/Layer Lab/GUI/a.png')), false);
  assert.deepEqual(orphanMetas(wt, []).sort(), ['Assets/Layer Lab/GUI/Prefabs/b.prefab.meta', 'Assets/Layer Lab/GUI/a.png.meta']);
  assert.match(orphanMetaReason(wt, []), /2 tracked \.meta files/);
});
