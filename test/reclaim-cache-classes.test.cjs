'use strict';

// Which ignored files a finished worktree may hold and still be removed: each class here is
// rebuilt by a tool or is an exact copy of the main checkout that worktree-art.sh re-syncs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
// load-ts swaps HOME for a throwaway, so the real hive path is fixed first.
const WORKTREE_ART = path.join(os.homedir(), 'HarnessAgents', 'hive', 'bin', 'worktree-art.sh');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { isRegenerable, ignoredNonCache } = loadTs('src/main/worktreeCloseout.ts');
const { auditWorktree, realLeftoverDeps } = loadTs('src/main/leftovers.ts');

const IGNORES = [
  'Assets/Paid/', '__pycache__/', 'Tools/SplatSprites/.cache/', 'Other/.cache/', 'docs/measurements/measure.db',
  'docs/measurements/*-night-*.json', 'Tools/SplatSprites/out/', 'Tools/SplatSprites/engine/points/', '.tmp/', 'Builds/', 'out/', 'dist-next/', '*.csproj', '*.sln', '*.secret', 'LightingData.asset', ''
].join('\n');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
function put(dir, rel, value = 'fixture bytes\n') {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), value);
}
/** A main checkout with a linked worktree, both carrying the same ignore rules. */
function fixture(t, tracked = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-cache-classes-'));
  t.after(() => rmTree(root));
  const main = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'master');
  put(main, '.gitignore', IGNORES);
  for (const [rel, body] of Object.entries(tracked)) put(main, rel, body);
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'base');
  git(main, 'worktree', 'add', '-q', '-b', 'w', wt);
  return { root, main, wt };
}
/** Copy main's file into the worktree the way rsync -a does: same bytes, same mtime. */
function synced(f, rel, body = 'paid pack bytes\n') {
  put(f.main, rel, body);
  put(f.wt, rel, body);
  stampBoth(f, rel, Math.floor(Date.now() / 1000));
}
/** Give both copies the same whole-second mtime. statSync().mtime is a Date rounded to the nearest
 *  millisecond, so copying it could carry a main mtime of N.9996s into N+1s on the worktree copy
 *  and fail the second-level quick check (the rare full-suite red). */
function stampBoth(f, rel, seconds) {
  for (const dir of [f.main, f.wt]) fs.utimesSync(path.join(dir, rel), seconds, seconds);
}
const nonCache = (f) => {
  const r = ignoredNonCache(f.wt, (args) => {
    const p = spawnSync('git', ['-C', f.wt, ...args], { encoding: 'utf8' });
    return p.status === 0 ? p.stdout : null;
  });
  assert.ok('files' in r, r.error);
  return r.files;
};

test('an ignored file identical to the main checkout copy is re-syncable', t => {
  const f = fixture(t);
  synced(f, 'Assets/Paid/Water/Example.unity');
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/Water/Example.unity'), true);
  synced(f, 'Assets/Paid/big.asset', Buffer.alloc(300_000, 7));
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/big.asset'), true, 'identical across several reads');
  assert.deepEqual(nonCache(f), []);
});

test('a main mtime a hair under a second boundary does not split the quick check', t => {
  const f = fixture(t);
  put(f.main, 'Assets/Paid/edge.asset', 'edge\n');
  put(f.wt, 'Assets/Paid/edge.asset', 'edge\n');
  const edge = 1_800_000_000.9996;
  fs.utimesSync(path.join(f.main, 'Assets/Paid/edge.asset'), edge, edge);
  assert.equal(fs.statSync(path.join(f.main, 'Assets/Paid/edge.asset')).mtime.getTime(), 1_800_000_001_000, 'Date rounds up: the old copy hazard');
  stampBoth(f, 'Assets/Paid/edge.asset', 1_800_000_000);
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/edge.asset'), true);
});

/** Move one copy's mtime an hour on, as a rewrite of the same bytes does. */
function redate(dir, rel) {
  const later = Math.floor(Date.now() / 1000) + 3600;
  fs.utimesSync(path.join(dir, rel), later, later);
}

test("an ignored file identical to main's copy is re-syncable whatever either date says", t => {
  const f = fixture(t);
  synced(f, 'Assets/Paid/a.asset');
  redate(f.wt, 'Assets/Paid/a.asset');
  synced(f, 'Assets/Paid/b.asset');
  redate(f.main, 'Assets/Paid/b.asset');
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/a.asset'), true, 'the worktree copy is newer');
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/b.asset'), true, 'main\'s copy is newer');
  assert.deepEqual(nonCache(f), []);
});

test('a same-size ignored file with another date and other bytes is kept, and same-date copies are not read after it', t => {
  const f = fixture(t);
  synced(f, 'Assets/Paid/edited.asset', 'abc\n');
  put(f.wt, 'Assets/Paid/edited.asset', 'xyz\n');
  redate(f.wt, 'Assets/Paid/edited.asset');
  synced(f, 'Assets/Paid/same.asset');
  // An unreadable main copy would be named if it were read.
  fs.chmodSync(path.join(f.main, 'Assets/Paid/same.asset'), 0);
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/edited.asset'), false);
  assert.deepEqual(nonCache(f), ['Assets/Paid/edited.asset']);
});

test('an ignored file the worktree changed to another size is kept, even at the same date', t => {
  const f = fixture(t);
  synced(f, 'Assets/Paid/b.asset', 'abc\n');
  put(f.wt, 'Assets/Paid/b.asset', 'abcd\n');
  const { atime, mtime } = fs.statSync(path.join(f.main, 'Assets/Paid/b.asset'));
  fs.utimesSync(path.join(f.wt, 'Assets/Paid/b.asset'), atime, mtime);
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/b.asset'), false, 'size differs');
  assert.deepEqual(nonCache(f), ['Assets/Paid/b.asset']);
});

test('an ignored file with main\'s size and mtime but different bytes is kept', t => {
  const f = fixture(t);
  synced(f, 'Assets/Paid/c.asset', 'abc\n');
  put(f.wt, 'Assets/Paid/c.asset', 'xyz\n');
  const { atime, mtime } = fs.statSync(path.join(f.main, 'Assets/Paid/c.asset'));
  fs.utimesSync(path.join(f.wt, 'Assets/Paid/c.asset'), atime, mtime);
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/c.asset'), false);
  const big = Buffer.alloc(300_000, 7);
  synced(f, 'Assets/Paid/d.asset', big);
  const changed = Buffer.from(big); changed[changed.length - 1] = 8;
  put(f.wt, 'Assets/Paid/d.asset', changed);
  const d = fs.statSync(path.join(f.main, 'Assets/Paid/d.asset'));
  fs.utimesSync(path.join(f.wt, 'Assets/Paid/d.asset'), d.atime, d.mtime);
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/d.asset'), false, 'last byte differs past the first read');
  assert.deepEqual(nonCache(f).sort(), ['Assets/Paid/c.asset', 'Assets/Paid/d.asset']);
});

test('an ignored file the main checkout lacks is kept', t => {
  const f = fixture(t);
  put(f.wt, 'Assets/Paid/only-here.asset');
  assert.equal(isRegenerable(f.wt, 'Assets/Paid/only-here.asset'), false);
});

test('the main checkout never counts its own ignored files as copies of itself', t => {
  const f = fixture(t);
  put(f.main, 'Assets/Paid/a.asset');
  assert.equal(isRegenerable(f.main, 'Assets/Paid/a.asset'), false);
});

test('a symlink in the worktree is not a copy, even pointing at the main file', t => {
  const f = fixture(t);
  put(f.main, 'notes.secret', 'irreplaceable');
  fs.symlinkSync(path.join(f.main, 'notes.secret'), path.join(f.wt, 'notes.secret'));
  assert.equal(isRegenerable(f.wt, 'notes.secret'), false);
});

test('worktree-art.sh sync restores exactly what the re-sync rule lets go', { skip: !fs.existsSync(WORKTREE_ART) && 'no hive worktree-art.sh' }, t => {
  const f = fixture(t);
  put(f.main, 'Assets/Paid/Water/Example.unity', 'paid scene\n');
  put(f.main, 'Assets/Paid/Water/Profile.asset', 'paid profile\n');
  const sync = () => assert.equal(spawnSync('bash', [WORKTREE_ART, 'sync', f.main, f.wt], { encoding: 'utf8' }).status, 0);
  sync();
  for (const rel of ['Assets/Paid/Water/Example.unity', 'Assets/Paid/Water/Profile.asset']) assert.equal(isRegenerable(f.wt, rel), true, rel);
  rmTree(path.join(f.wt, 'Assets/Paid'));
  sync();
  assert.equal(fs.readFileSync(path.join(f.wt, 'Assets/Paid/Water/Example.unity'), 'utf8'), 'paid scene\n');
  assert.deepEqual(nonCache(f), []);
});

test('__pycache__ is a cache at any depth', t => {
  const f = fixture(t);
  put(f.wt, 'scripts/__pycache__/measure-db.cpython-312.pyc');
  assert.equal(isRegenerable(f.wt, 'scripts/__pycache__/measure-db.cpython-312.pyc'), true);
  assert.deepEqual(nonCache(f), []);
});

test('SplatSprites .cache is a cache; a .cache anywhere else is not', t => {
  const f = fixture(t);
  put(f.wt, 'Tools/SplatSprites/.cache/chrome/Default/Account Web Data');
  put(f.wt, 'Tools/SplatSprites/.cache/blend-guides/0c10b6d7971bb1eb30def486.npz');
  put(f.wt, 'Other/.cache/keep.txt');
  assert.equal(isRegenerable(f.wt, 'Tools/SplatSprites/.cache/chrome/Default/Account Web Data'), true);
  assert.deepEqual(nonCache(f), ['Other/.cache/keep.txt']);
});

test('SplatSprites exports and point files are caches only where render.sh can rebuild them', t => {
  const bare = fixture(t);
  put(bare.wt, 'Tools/SplatSprites/out/export/a.png');
  assert.equal(isRegenerable(bare.wt, 'Tools/SplatSprites/out/export/a.png'), false, 'no render.sh');
  const f = fixture(t, { 'Tools/SplatSprites/render.sh': '#!/bin/bash\n' });
  put(f.wt, 'Tools/SplatSprites/out/export/a.png');
  put(f.wt, 'Tools/SplatSprites/engine/points/bellows-hare_walk.bin');
  assert.deepEqual(nonCache(f), []);
});

test('learn-overnight scratch under .tmp/learn is a cache; the rest of .tmp is not', t => {
  const f = fixture(t, { 'scripts/learn-overnight.sh': '#!/bin/bash\n' });
  put(f.wt, '.tmp/learn/2026-12-07-night/m0.mlp');
  put(f.wt, '.tmp/other/keep.txt');
  assert.deepEqual(nonCache(f), ['.tmp/other/keep.txt']);
});

test('Builds output is a cache in a Unity project only', t => {
  const other = fixture(t);
  put(other.wt, 'Builds/Captures/a.png');
  assert.equal(isRegenerable(other.wt, 'Builds/Captures/a.png'), false, 'not a Unity project');
  const f = fixture(t, { 'ProjectSettings/ProjectVersion.txt': 'v\n' });
  put(f.wt, 'Builds/Captures/a.png');
  put(f.wt, 'Builds/WebGLRelease/Build/x.wasm.br');
  assert.deepEqual(nonCache(f), []);
});

test('measure.db is a cache only where measure-db.py can rebuild it, and its local nightly manifests are not', t => {
  const bare = fixture(t);
  put(bare.wt, 'docs/measurements/measure.db');
  assert.equal(isRegenerable(bare.wt, 'docs/measurements/measure.db'), false, 'no rebuild script');
  const f = fixture(t, { 'scripts/measure-db.py': '# rebuild\n' });
  put(f.wt, 'docs/measurements/measure.db');
  put(f.wt, 'docs/measurements/2026-11-01-night-1.json');
  assert.deepEqual(nonCache(f), ['docs/measurements/2026-11-01-night-1.json']);
});

test('Camp build output out/ and dist-next/ is a cache only in a repo that builds them', t => {
  const other = fixture(t);
  put(other.wt, 'out/main/index.js');
  put(other.wt, 'dist-next/x.AppImage');
  assert.deepEqual(nonCache(other).sort(), ['dist-next/x.AppImage', 'out/main/index.js']);
  const f = fixture(t, { 'package.json': JSON.stringify({ main: 'out/main/index.js' }), 'local-build.sh': '#!/bin/bash\n' });
  put(f.wt, 'out/main/index.js');
  put(f.wt, 'out/camp-build-sha');
  put(f.wt, 'dist-next/linux-unpacked/LICENSE.electron.txt');
  put(f.wt, 'dist-next/Munder-Difflin-0.4.6-linux-x86_64.AppImage');
  assert.equal(isRegenerable(f.wt, 'out/'), true);
  assert.equal(isRegenerable(f.wt, 'dist-next/'), true);
  assert.deepEqual(nonCache(f), []);
});

test('Unity project files at a Unity project root are caches; anywhere else they are not', t => {
  const other = fixture(t);
  put(other.wt, 'Assembly-CSharp.csproj');
  assert.equal(isRegenerable(other.wt, 'Assembly-CSharp.csproj'), false, 'not a Unity project');
  const f = fixture(t, { 'ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.0.0f1\n' });
  put(f.wt, 'Assembly-CSharp.csproj');
  put(f.wt, 'DiD-charmander.sln');
  put(f.wt, 'Tools/Helper.csproj');
  assert.deepEqual(nonCache(f), ['Tools/Helper.csproj']);
});

test('baked lighting is kept unless main holds the same bake', t => {
  const f = fixture(t, { 'ProjectSettings/ProjectVersion.txt': 'v\n' });
  put(f.wt, 'Assets/Scenes/A/LightingData.asset', 'bake only here');
  synced(f, 'Assets/Scenes/B/LightingData.asset', 'same bake');
  assert.deepEqual(nonCache(f), ['Assets/Scenes/A/LightingData.asset']);
});

test('the leftover audit passes a tree holding only these classes and names the rest', async t => {
  const f = fixture(t, { 'scripts/measure-db.py': '#\n', 'ProjectSettings/ProjectVersion.txt': 'v\n' });
  synced(f, 'Assets/Paid/Water/Example.unity');
  put(f.wt, 'scripts/__pycache__/a.pyc');
  put(f.wt, 'Tools/SplatSprites/.cache/run/x');
  put(f.wt, 'docs/measurements/measure.db');
  put(f.wt, 'Assembly-CSharp.csproj');
  assert.deepEqual(await auditWorktree(realLeftoverDeps, f.wt, {}), { ok: true, issues: [] });
  put(f.wt, 'probe.secret', 'irreplaceable');
  const a = await auditWorktree(realLeftoverDeps, f.wt, {});
  assert.equal(a.ok, false);
  assert.match(a.issues.join('; '), /"probe.secret"/);
  assert.doesNotMatch(a.issues.join('; '), /Paid|pycache|SplatSprites|measure|csproj/);
});

test('an ignored folder with nothing in it is not named; one git cannot list is', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.wt, 'Assets/Paid/Empty/Nested'), { recursive: true });
  assert.deepEqual(nonCache(f), []);
  const { NonCacheFiles } = loadTs('src/main/worktreeCloseout.ts');
  put(f.wt, 'Assets/Paid/Empty/hidden.asset');
  const listed = (inner) => { const acc = new NonCacheFiles(f.wt); acc.addFolder('Assets/Paid/', inner); return acc.files(); };
  assert.deepEqual(listed(''), ['Assets/Paid/'], 'git listed nothing but a file is there');
  assert.deepEqual(listed(null), ['Assets/Paid/'], 'git failed');
});

test('quick-check copies are byte-read only when nothing else holds the tree', async t => {
  const f = fixture(t);
  synced(f, 'Assets/Paid/big.asset', 'same bytes\n');
  // An unreadable main copy shows whether the compare ran: it fails closed when it does.
  fs.chmodSync(path.join(f.main, 'Assets/Paid/big.asset'), 0);
  assert.deepEqual(nonCache(f), ['Assets/Paid/big.asset'], 'a removal would rest on it, so it is read and held');
  put(f.wt, 'notes.secret', 'irreplaceable');
  assert.deepEqual(nonCache(f), ['notes.secret'], 'the tree is held already, so the copy is not read');
  const a = await auditWorktree(realLeftoverDeps, f.wt, {});
  assert.match(a.issues.join('; '), /"notes.secret"/);
  assert.doesNotMatch(a.issues.join('; '), /big.asset/);
});
