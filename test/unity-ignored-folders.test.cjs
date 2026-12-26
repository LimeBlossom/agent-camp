'use strict';
// Stays real-git and real-cp because it asserts which folders git itself reports as ignored, how a worktree names its
// main checkout, and what the copy leaves on disk; the broker's half is in unity-broker.test.

// Run snip165144-mapview-08a48-r3, 2026-12-22: GravityTactics ignores Resources/BakedMaps and BakedMaps.meta, so the
// worktree had no sign of the folder, nothing brought it over, and the map rendered with every room empty.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { AssetMountPlanner, copyIgnoredAssets } = loadTs('src/main/unityAssetMounts.ts');

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
const put = (root, rel, text) => {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const BAKED = 'Assets/_Project/Resources/BakedMaps';

/** A main checkout with ignored folders beside tracked files, and a worktree of it. `prefix` puts the project in a subfolder. */
function repos(t, prefix = '') {
  const base = tmp(t, 'md-ignored-');
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  const project = path.join(main, prefix);
  put(project, '.gitignore', [BAKED + '/', BAKED + '.meta', 'Assets/Art/', 'Assets/Art.meta', '.idea/'].join('\n') + '\n');
  put(project, 'Assets/_Project/Resources/own.asset', 'tracked');
  git(main, 'add', '-A');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  put(project, BAKED + '/title.prefab', 'title');
  put(project, BAKED + '.meta', 'guid: baked');
  put(project, 'Assets/Art/Pack/a.png', 'a');
  put(project, 'Assets/Art/Pack.meta', 'guid: pack');
  put(project, 'Assets/Art/Other/b.png', 'b');
  put(project, 'Assets/Art.meta', 'guid: art');
  put(project, 'Assets/.idea/x.xml', 'junk');
  const wt = path.join(base, 'wt');
  git(main, 'worktree', 'add', '-q', wt, '-b', 'card');
  return { main: project, project: path.join(wt, prefix) };
}

/** Plans the launch as the broker does, then makes its copies. */
async function fill(t, project, assets) {
  const request = path.join(tmp(t, 'md-ignored-req-'), 'r.json');
  fs.writeFileSync(request, '{}');
  const planned = new AssetMountPlanner(() => assets).plan(request, project, {});
  assert.equal(planned.ok, true, planned.reason);
  return { ...planned.value, refusal: await copyIgnoredAssets(planned.value) };
}

for (const [name, prefix, configured] of [
  ['a configured source', '', true],
  ['no config entry', '', false],
  ['a project in a subfolder', 'game', false]
]) {
  test(`a worktree gets the ignored folders and their ignored .meta as copies, with ${name}`, async (t) => {
    const { main, project } = repos(t, prefix);
    const plan = await fill(t, project, configured ? { source: main, folders: [] } : null);
    assert.equal(plan.refusal, null);
    assert.equal(read(project, BAKED + '/title.prefab'), 'title');
    assert.equal(read(project, BAKED + '.meta'), 'guid: baked');
    assert.equal(read(project, 'Assets/Art/Pack/a.png'), 'a');
    assert.equal(read(project, 'Assets/Art.meta'), 'guid: art');
    assert.equal(fs.existsSync(path.join(project, 'Assets/.idea')), false, 'Unity never imports a hidden folder');
    assert.deepEqual(plan.mounts, [], 'a mount would let the run write into the main checkout');
    assert.equal(plan.source, null, 'a copy shares nothing, so the run waits for no other run');

    // A rebuild in the run deletes entries and rewrites them.
    fs.writeFileSync(path.join(project, BAKED, 'title.prefab'), 'rebuilt');
    fs.rmSync(path.join(project, 'Assets/Art'), { recursive: true });
    assert.equal(read(main, BAKED + '/title.prefab'), 'title');
    assert.equal(read(main, 'Assets/Art/Pack/a.png'), 'a');
  });
}

test('a checkout with its own files in an ignored folder gets the missing subfolders and keeps the rest', async (t) => {
  const { main, project } = repos(t);
  put(project, BAKED + '/title.prefab', 'own bake');
  put(project, 'Assets/Art/Pack/a.png', 'own art');
  const plan = await fill(t, project, { source: main, folders: [] });
  assert.equal(plan.refusal, null);
  assert.equal(read(project, BAKED + '/title.prefab'), 'own bake');
  assert.equal(read(project, 'Assets/Art/Pack/a.png'), 'own art');
  assert.equal(read(project, 'Assets/Art/Other/b.png'), 'b');
});

test('a folder that holds only metas keeps them and gets the files around them', async (t) => {
  const { main, project } = repos(t);
  put(project, BAKED + '/kept.meta', 'guid: kept');
  const plan = await fill(t, project, { source: main, folders: [] });
  assert.equal(plan.refusal, null);
  assert.equal(read(project, BAKED + '/kept.meta'), 'guid: kept');
  assert.equal(read(project, BAKED + '/title.prefab'), 'title');
});

test('a listed folder stays a mount, is not copied again, and still gets its ignored .meta', async (t) => {
  const { main, project } = repos(t);
  const plan = await fill(t, project, { source: main, folders: ['Assets/Art/Pack'] });
  assert.equal(plan.refusal, null);
  assert.deepEqual(plan.mounts.map((m) => m.dst), [path.join(project, 'Assets/Art/Pack')]);
  assert.equal(fs.existsSync(path.join(project, 'Assets/Art/Pack/a.png')), false, 'the mount gives it, not a copy');
  assert.equal(read(project, 'Assets/Art/Pack.meta'), 'guid: pack');
  assert.equal(read(project, 'Assets/Art/Other/b.png'), 'b');
});

test('a copy that fails refuses the run, names the folder and leaves no part of it', { skip: process.getuid?.() === 0 }, async (t) => {
  const { main, project } = repos(t);
  fs.chmodSync(path.join(main, BAKED, 'title.prefab'), 0o000);
  const plan = await fill(t, project, { source: main, folders: [] });
  assert.match(plan.refusal, /could not copy the gitignored asset .*BakedMaps to .*so the run would be missing it/);
  assert.equal(fs.existsSync(path.join(project, BAKED)), false);
  assert.deepEqual(fs.readdirSync(path.join(project, 'Assets/_Project/Resources')).filter((n) => n.startsWith('.camp-copy-')), []);
});

// A listed folder inside an ignored one makes the copy go file by file, so a failure leaves some files behind. Those
// must not pass for the checkout's own, or the rerun leaves the rest out and says nothing.
test('a copy that failed partway is finished by the next run', { skip: process.getuid?.() === 0 }, async (t) => {
  const { main, project } = repos(t);
  put(main, 'Assets/Art/a.png', 'a');
  put(main, 'Assets/Art/z.png', 'z');
  put(main, 'Assets/Art/z.png.meta', 'guid: z');
  const assets = { source: main, folders: ['Assets/Art/Pack'] };
  fs.chmodSync(path.join(main, 'Assets/Art/z.png'), 0o000);
  assert.match((await fill(t, project, assets)).refusal, /could not copy the gitignored asset .*z\.png/);
  assert.equal(read(project, 'Assets/Art/a.png'), 'a', 'the repro needs a partly filled folder');

  fs.chmodSync(path.join(main, 'Assets/Art/z.png'), 0o644);
  assert.equal((await fill(t, project, assets)).refusal, null);
  assert.equal(read(project, 'Assets/Art/z.png'), 'z');
  assert.equal(read(project, 'Assets/Art/z.png.meta'), 'guid: z');
  assert.deepEqual(fs.readdirSync(path.join(project, 'Assets/Art')).filter((n) => n.startsWith('.camp-')), []);

  // Finished, so what the checkout holds is its own again.
  fs.rmSync(path.join(project, 'Assets/Art/z.png'));
  assert.equal((await fill(t, project, assets)).refusal, null);
  assert.equal(fs.existsSync(path.join(project, 'Assets/Art/z.png')), false);
});

test('a run on the main checkout itself copies nothing', async (t) => {
  const { main } = repos(t);
  for (const assets of [{ source: main, folders: [] }, null]) assert.deepEqual((await fill(t, main, assets)).copies, []);
});

test('a listing git cannot make refuses the run and names the main checkout', (t) => {
  const { main, project } = repos(t);
  fs.writeFileSync(path.join(main, '.git', 'index'), 'not an index');
  const planned = new AssetMountPlanner(() => ({ source: main, folders: [] })).plan(path.join(main, 'no-request'), project, {});
  assert.equal(planned.ok, false);
  assert.ok(planned.reason.includes(`gitignored asset folders of the main checkout ${main}`), planned.reason);
});
