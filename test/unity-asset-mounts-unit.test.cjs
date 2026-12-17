'use strict';
// Gitignored-asset mounts, orphan metas and ignored-orphan folders on the in-memory fs and a scripted git (setAssetMountsOs seam).
// The real-disk, real-git cases stay in unity-orphan-metas, unity-ignored-orphan-folders and unity-gitignored-assets (integration half).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { fakeAssetOs } = require('../test-support/fake-asset-os.cjs');

const m = loadTs('src/main/unityAssetMounts.ts');
const P = '/w/proj';
const MAIN = '/w/main';

function setup(t, opts) {
  const w = fakeAssetOs(opts);
  const restore = m.setAssetMountsOs(w.os);
  t.after(restore);
  return w;
}
const metaTracked = [
  'Assets/Pack.meta', 'Assets/Pack/Textures.meta', 'Assets/Pack/Textures/a.png.meta',
  'Assets/Pack/Materials.meta', 'Assets/Pack/Materials/m.mat.meta', 'Assets/Own/x.cs.meta', 'Tools/notUnity.txt.meta'
];
const packFiles = (root, withPayload) => {
  const f = {};
  for (const r of metaTracked) f[root + '/' + r] = 'guid';
  if (withPayload) { f[root + '/Assets/Pack/Textures/a.png'] = 'png'; f[root + '/Assets/Pack/Materials/m.mat'] = 'mat'; }
  f[root + '/Assets/Own/x.cs'] = 'x';
  return f;
};

test('a checkout with every asset present has no orphan metas', (t) => {
  setup(t, { seed: packFiles(P, true), tracked: { [P]: metaTracked } });
  assert.deepEqual(m.orphanMetas(P, []), []);
  assert.equal(m.orphanMetaReason(P, []), null);
});

test('metas whose payload is missing are listed and named; metas outside Assets/Packages are not Unity\'s', (t) => {
  setup(t, { seed: packFiles(P, false), tracked: { [P]: metaTracked } });
  assert.deepEqual(m.orphanMetas(P, []).sort(), ['Assets/Pack/Materials/m.mat.meta', 'Assets/Pack/Textures/a.png.meta']);
  const why = m.orphanMetaReason(P, []);
  assert.match(why, /2 tracked \.meta files/);
  assert.match(why, /Unity deletes/);
});

test('an asset a mount gives the run is not an orphan', (t) => {
  setup(t, { seed: { ...packFiles(P, false), [MAIN + '/Assets/Pack/Textures/a.png']: 'png', [MAIN + '/Assets/Pack/Materials/m.mat']: 'mat' }, tracked: { [P]: metaTracked } });
  const mounts = [
    { src: MAIN + '/Assets/Pack/Textures/a.png', dst: P + '/Assets/Pack/Textures/a.png', file: true },
    { src: MAIN + '/Assets/Pack/Materials', dst: P + '/Assets/Pack/Materials' }
  ];
  assert.deepEqual(m.orphanMetas(P, mounts), []);
  assert.deepEqual(m.orphanMetas(P, mounts.slice(1)), ['Assets/Pack/Textures/a.png.meta']);
});

test('a project outside version control is not judged', (t) => {
  setup(t, { seed: { [P + '/Assets/a.png.meta']: 'g' } });
  assert.deepEqual(m.orphanMetas(P, []), []);
});

test('an orphan meta whose asset main has and git ignores adds the highest metas-only folder; one git does not ignore stays out', (t) => {
  const tracked = ['Assets/Pie.meta', 'Assets/Pie/a.png.meta', 'Assets/Other.meta', 'Assets/Other/b.png.meta', 'Assets/Listed/c.png.meta'];
  const seed = {
    ...Object.fromEntries(tracked.map((r) => [P + '/' + r, 'g'])),
    [MAIN + '/Assets/Pie/a.png']: 'png', [MAIN + '/Assets/Other/b.png']: 'png', [MAIN + '/Assets/Listed/c.png']: 'png'
  };
  setup(t, { seed, tracked: { [P]: tracked }, ignored: { [MAIN]: ['Assets/Pie'] } });
  const out = m.withIgnoredOrphanFolders(P, { source: MAIN, folders: ['Assets/Listed'] });
  assert.deepEqual(out.folders, ['Assets/Listed', 'Assets/Pie']);
  assert.equal(m.withIgnoredOrphanFolders(P, null), null);
});

test('a folder main has empty is mirrored into the project so its tracked meta is not orphaned', (t) => {
  const w = setup(t, { seed: { [P + '/Assets/sound.meta']: 'g' }, tracked: { [P]: ['Assets/sound.meta'] } });
  w.disk.fs.mkdirSync(MAIN + '/Assets/sound');
  assert.match(m.orphanMetaReason(P, []) ?? '', /Assets\/sound\.meta/);
  assert.deepEqual(m.mirrorEmptyFolders(P, { source: MAIN, folders: [] }), ['Assets/sound']);
  assert.equal(m.orphanMetaReason(P, []), null);
});

test('gitignoredAssetMounts: absent folder mounts whole; present one mounts only the missing subfolders; missing in main refuses; escaping paths refuse', (t) => {
  setup(t, { seed: {
    [MAIN + '/Assets/A/x.bin']: 'x', [MAIN + '/Assets/B/new/y.bin']: 'y', [MAIN + '/Assets/B/old/z.bin']: 'z', [MAIN + '/Assets/B/loose.txt']: 'l',
    [P + '/Assets/B/old/z.cs']: 'tracked'
  } });
  const r = m.gitignoredAssetMounts(P, { source: MAIN, folders: ['Assets/A', 'Assets/B'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.map((x) => [x.src, x.dst, !!x.file]), [
    [MAIN + '/Assets/A', P + '/Assets/A', false],
    [MAIN + '/Assets/B/loose.txt', P + '/Assets/B/loose.txt', true],
    [MAIN + '/Assets/B/new', P + '/Assets/B/new', false],
    [MAIN + '/Assets/B/old/z.bin', P + '/Assets/B/old/z.bin', true]
  ]);
  const miss = m.gitignoredAssetMounts(P, { source: MAIN, folders: ['Assets/Nope'] });
  assert.equal(miss.ok, false);
  assert.match(miss.reason, /missing from its main checkout/);
  assert.equal(m.gitignoredAssetMounts(P, { source: MAIN, folders: ['../x'] }).ok, false);
  assert.deepEqual(m.gitignoredAssetMounts(P, null), { ok: true, value: [] });
});

test('makeMountPoints creates the missing mount folders and files; removeMountPoints removes only those, leaving a non-empty one', (t) => {
  const w = setup(t, { seed: { [P + '/Assets/keep/f.txt']: 'k' } });
  const mounts = [{ src: MAIN + '/a', dst: P + '/Assets/New/Deep' }, { src: MAIN + '/f', dst: P + '/Assets/keep/loose.bin', file: true }];
  const created = m.makeMountPoints(mounts);
  assert.deepEqual(created.sort(), [P + '/Assets/New', P + '/Assets/keep/loose.bin']);
  assert.ok(w.disk.fs.existsSync(P + '/Assets/New/Deep'));
  m.removeMountPoints(created, mounts);
  assert.equal(w.disk.fs.existsSync(P + '/Assets/New'), false);
  assert.equal(w.disk.fs.existsSync(P + '/Assets/keep/loose.bin'), false);
  assert.ok(w.disk.fs.existsSync(P + '/Assets/keep/f.txt'));
});

test('makeMountPoints refuses a mount point that is a file', (t) => {
  setup(t, { seed: { [P + '/Assets/F']: 'file' } });
  assert.throws(() => m.makeMountPoints([{ src: MAIN + '/F', dst: P + '/Assets/F' }]), /exists and is not a folder/);
});

test('assetsForProject matches the entry by the project origin through the git seam', (t) => {
  const w = setup(t, { origins: { [P]: 'git@x:r.git' } });
  const entries = [{ origin: 'git@y:o.git', source: '/o', folders: ['A'] }, { origin: 'git@x:r.git', source: MAIN, folders: ['Assets/A'] }];
  assert.deepEqual(m.assetsForProject(entries, P), { source: MAIN, folders: ['Assets/A'] });
  assert.equal(m.assetsForProject(entries, '/w/other'), null);
  assert.equal(m.assetsForProject('nope', P), null);
  assert.ok(w.calls.length >= 1);
});
