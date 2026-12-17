'use strict';
// Stays real-git because the partly-tracked and read-once-per-folder cases need real git; the in-memory half is unity-asset-mounts-unit.

// Dec 12, 7:50 pm to Dec 13: every GravityTactics merge gate was refused (109 in a row) for 696 tracked
// .meta files under Assets/Simple Pie Menu whose payload is gitignored. The main checkout had the payload,
// but the project's hand-kept vendor folder list did not name that pack, so nothing mounted it. A folder
// the main checkout has, git ignores there, and tracked metas need is now added to the run's mounts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { withIgnoredOrphanFolders, mirrorEmptyFolders, gitignoredAssetMounts, orphanMetaReason } = loadTs('src/main/unityBroker.ts');

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });

/** A main checkout with a listed pack and an unlisted one, both tracked as metas with gitignored payload,
 *  and a clone of it (a gate tree), which gets the metas but none of the payload. */
function repos(t, extra = {}) {
  const main = tmp('ignored-orphans-main-');
  const gate = tmp('ignored-orphans-gate-');
  t.after(() => { fs.rmSync(main, { recursive: true, force: true }); fs.rmSync(gate, { recursive: true, force: true }); });
  const files = {
    '.gitignore': 'Assets/Listed/**/*.png\nAssets/Pie Menu/**\n!Assets/Pie Menu/**/*.meta\n!Assets/Pie Menu/**/\nAssets/Tips/\nAssets/Own/wip.txt\n',
    'Assets/Listed.meta': 'guid: 1\n',
    'Assets/Listed/a.png.meta': 'guid: 2\n',
    'Assets/Listed/a.png': 'png',
    'Assets/Pie Menu.meta': 'guid: 3\n',
    'Assets/Pie Menu/Anim/h.anim.meta': 'guid: 4\n',
    'Assets/Pie Menu/Anim/h.anim': 'anim',
    'Assets/sound.meta': 'guid: 5\n',
    'Assets/Tips.meta': 'guid: 6\n',
    'Assets/Tips/tip.txt': 'tip'
  };
  fs.mkdirSync(path.join(main, 'Assets/sound'), { recursive: true });
  for (const [rel, body] of Object.entries({ ...files, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(main, rel)), { recursive: true });
    fs.writeFileSync(path.join(main, rel), body);
  }
  git(main, 'init', '-q');
  git(main, 'add', '-A');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'packs');
  fs.rmSync(gate, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', main, gate]);
  return { main, gate };
}

test('an unlisted pack the main checkout has and ignores is added, and the run is no longer refused', (t) => {
  const { main, gate } = repos(t);
  const listed = { source: main, folders: ['Assets/Listed'] };
  const before = gitignoredAssetMounts(gate, listed);
  assert.match(orphanMetaReason(gate, before.value) ?? '', /Pie Menu/);

  const assets = withIgnoredOrphanFolders(gate, listed);
  assert.deepEqual(assets.folders, ['Assets/Listed', 'Assets/Pie Menu', 'Assets/Tips']);
  mirrorEmptyFolders(gate, assets);
  const after = gitignoredAssetMounts(gate, assets);
  assert.ok(after.ok);
  assert.equal(orphanMetaReason(gate, after.value), null);
});

test('a pack the main checkout lacks is not added, so the refusal still names it', (t) => {
  const { main, gate } = repos(t);
  fs.rmSync(path.join(main, 'Assets/Pie Menu/Anim/h.anim'));
  const assets = withIgnoredOrphanFolders(gate, { source: main, folders: ['Assets/Listed'] });
  assert.deepEqual(assets.folders, ['Assets/Listed', 'Assets/Tips']);
  assert.match(orphanMetaReason(gate, gitignoredAssetMounts(gate, assets).value) ?? '', /Pie Menu/);
});

test('no known main checkout leaves the assets as they were', (t) => {
  const { gate } = repos(t);
  assert.equal(withIgnoredOrphanFolders(gate, null), null);
});

test('a folder the main checkout has empty is made in the tree, so its tracked meta is not an orphan', (t) => {
  const { main, gate } = repos(t);
  const assets = withIgnoredOrphanFolders(gate, { source: main, folders: ['Assets/Listed'] });
  assert.match(orphanMetaReason(gate, gitignoredAssetMounts(gate, assets).value) ?? '', /Assets\/sound\.meta/);
  assert.deepEqual(mirrorEmptyFolders(gate, assets), ['Assets/sound']);
  assert.equal(orphanMetaReason(gate, gitignoredAssetMounts(gate, assets).value), null);
});

test('a partly tracked folder is never added whole: only its ignored orphan asset is, so uncommitted files in main stay out', (t) => {
  const { main, gate } = repos(t, {
    'Assets/Own/x.cs': 'class X {}',
    'Assets/Own/x.cs.meta': 'guid: 7\n',
    'Assets/Own/wip.txt.meta': 'guid: 8\n',
    'Assets/Own/wip.txt': 'uncommitted'
  });
  fs.writeFileSync(path.join(main, 'Assets/Own/scratch.cs'), 'class Scratch {}');
  const assets = withIgnoredOrphanFolders(gate, { source: main, folders: ['Assets/Listed', 'Assets/Pie Menu', 'Assets/Tips'] });
  assert.ok(!assets.folders.includes('Assets/Own'), JSON.stringify(assets.folders));
  assert.ok(assets.folders.includes('Assets/Own/wip.txt'), JSON.stringify(assets.folders));
  const mounts = gitignoredAssetMounts(gate, assets).value;
  assert.ok(mounts.some((m) => m.file && m.dst === path.join(gate, 'Assets/Own/wip.txt')), JSON.stringify(mounts));
  assert.ok(!mounts.some((m) => m.dst.includes('scratch')), JSON.stringify(mounts));
  mirrorEmptyFolders(gate, assets);
  assert.equal(orphanMetaReason(gate, mounts), null);
});

// Dec 14: on the GravityTactics gate tree (12,939 orphan metas) this took 25 s on Camp's main thread at every
// EditMode gate, because each orphan re-walked the same metas-only folders. Each folder is now read once.
test('a big metas-only pack is read once per folder, not once per orphan meta', (t) => {
  const extra = {};
  for (let d = 0; d < 10; d++) {
    for (let f = 0; f < 30; f++) extra[`Assets/Pie Menu/Big/D${d}/f${f}.png.meta`] = `guid: b${d}-${f}\n`;
    extra[`Assets/Pie Menu/Big/D${d}.meta`] = `guid: bd${d}\n`;
  }
  const { main, gate } = repos(t, extra);
  const real = fs.readdirSync;
  let reads = 0;
  fs.readdirSync = function (...args) { reads++; return real.apply(this, args); };
  let assets;
  try { assets = withIgnoredOrphanFolders(gate, { source: main, folders: ['Assets/Listed'] }); } finally { fs.readdirSync = real; }
  assert.deepEqual(assets.folders, ['Assets/Listed', 'Assets/Pie Menu', 'Assets/Tips']);
  assert.ok(reads < 60, `readdirSync ran ${reads} times for 305 orphan metas in 13 folders`);
});
