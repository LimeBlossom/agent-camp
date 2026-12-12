'use strict';

// A worker checkout lacks the gitignored asset folders its project needs (HoverboardHostile's Assets/_Derived,
// the paid packs). The broker binds each missing folder read-only from the project's main checkout, or refuses
// the run and names the folder when that source is missing too.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { gitignoredAssetMounts, bwrapArgv, assetsForProject, makeMountPoints, removeMountPoints } = loadTs('src/main/unityBroker.ts');

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
function withFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

test('a checkout missing a listed folder gets it, bound from the main checkout', () => {
  const main = withFiles(tmp('gia-main-'), { 'Assets/_Derived/Trees/tree.fbx.meta': 'guid: 1\n' });
  const checkout = tmp('gia-clone-');
  const r = gitignoredAssetMounts(checkout, { source: main, folders: ['Assets/_Derived'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.value, [{ src: path.join(main, 'Assets/_Derived'), dst: path.join(checkout, 'Assets/_Derived') }]);
});

test('a folder the checkout fully has is not mounted over', () => {
  const main = withFiles(tmp('gia-main-'), { 'Assets/_Derived/a.meta': 'x' });
  const checkout = withFiles(tmp('gia-clone-'), { 'Assets/_Derived/a.meta': 'y' });
  const r = gitignoredAssetMounts(checkout, { source: main, folders: ['Assets/_Derived'] });
  assert.deepEqual(r, { ok: true, value: [] });
});

test('a partly tracked folder mounts only its missing subfolders, tracked files stay', () => {
  const main = withFiles(tmp('gia-main-'), {
    'Assets/_Derived/own.meta': 'x', 'Assets/_Derived/Trees/t.meta': 'g', 'Assets/_Derived/Mid/Deep/d.meta': 'g', 'Assets/_Derived/Mid/tracked.meta': 'x', 'Assets/_Derived/Trees.meta': 'g'
  });
  const checkout = withFiles(tmp('gia-clone-'), { 'Assets/_Derived/own.meta': 'y', 'Assets/_Derived/Mid/tracked.meta': 'x' });
  const r = gitignoredAssetMounts(checkout, { source: main, folders: ['Assets/_Derived'] });
  assert.equal(r.ok, true);
  const j = (b, p) => path.join(b, p);
  assert.deepEqual(r.value.map((m) => m.dst).sort(), [j(checkout, 'Assets/_Derived/Mid/Deep'), j(checkout, 'Assets/_Derived/Trees'), j(checkout, 'Assets/_Derived/Trees.meta')]);
  assert.equal(r.value.find((m) => m.dst.endsWith('Trees.meta')).file, true);
  assert.equal(r.value.find((m) => m.dst.endsWith('own.meta')), undefined);
  assert.equal(r.value.find((m) => m.dst.endsWith('Trees')).src, j(main, 'Assets/_Derived/Trees'));
});

test('a tracked file where main has a folder is skipped, not thrown on', () => {
  const main = withFiles(tmp('gia-main-'), { 'Assets/_Derived/Mid/x.meta': 'g', 'Assets/_Derived/Trees/t.meta': 'g' });
  const checkout = withFiles(tmp('gia-clone-'), { 'Assets/_Derived/own.meta': 'y', 'Assets/_Derived/Mid': 'a file' });
  const r = gitignoredAssetMounts(checkout, { source: main, folders: ['Assets/_Derived'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.value.map((m) => m.dst), [path.join(checkout, 'Assets/_Derived/Trees')]);
});

test('a listed folder missing from the main checkout refuses the run and names the folder', () => {
  const main = tmp('gia-main-empty-');
  const checkout = tmp('gia-clone-');
  const r = gitignoredAssetMounts(checkout, { source: main, folders: ['Assets/Protofactor'] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /Assets\/Protofactor/);
  assert.match(r.reason, /missing from its main checkout/);
});

test('a folder path that escapes the project is refused', () => {
  const r = gitignoredAssetMounts(tmp('gia-clone-'), { source: tmp('gia-main-'), folders: ['../outside'] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /\.\.\/outside/);
});

test('bwrapArgv binds an asset mount read-only', () => {
  const argv = bwrapArgv({
    project: '/p', resultsDir: '/r', userDirs: [], gpuNodes: [], x11Socket: null, unshareNet: false,
    overlays: [{ src: '/main/Assets/_Derived', dst: '/p/Assets/_Derived', ro: true }], command: ['unity']
  });
  const i = argv.indexOf('/main/Assets/_Derived');
  assert.deepEqual(argv.slice(i - 1, i + 2), ['--ro-bind', '/main/Assets/_Derived', '/p/Assets/_Derived']);
});

test("assetsForProject matches a checkout by its origin and returns that entry's source and folders", () => {
  const { execFileSync } = require("node:child_process");
  const dir = tmp("gia-cfg-");
  const cfg = path.join(dir, "unity-gitignored-assets.json");
  fs.writeFileSync(cfg, JSON.stringify([
    { origin: "/fixture/HoverboardHostile", source: "/fixture/HoverboardHostile", folders: ["Assets/_Derived"] },
    { origin: "/fixture/Other", source: "/fixture/Other", folders: ["Assets/Other"] }
  ]));
  const checkout = tmp("gia-checkout-");
  execFileSync("git", ["-C", checkout, "init", "-q"]);
  execFileSync("git", ["-C", checkout, "remote", "add", "origin", "/fixture/HoverboardHostile"]);
  const entries = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.deepEqual(assetsForProject(entries, checkout), { source: "/fixture/HoverboardHostile", folders: ["Assets/_Derived"] });
  assert.equal(assetsForProject(undefined, checkout), null, "no config entries, no assets");
  assert.equal(assetsForProject({ not: "a list" }, checkout), null, "a malformed config gets nothing");
  const bare = tmp("gia-bare-");
  assert.equal(assetsForProject(entries, bare), null, "a checkout with no matching origin gets nothing");
});

test('a loose-file mount gets an empty mount-point file, removed again with the folders it created', () => {
  const main = withFiles(tmp('gia-main-'), { 'Assets/_Derived/Trees.meta': 'g' });
  const checkout = withFiles(tmp('gia-clone-'), { 'Assets/_Derived/own.meta': 'y' });
  const r = gitignoredAssetMounts(checkout, { source: main, folders: ['Assets/_Derived'] });
  const dst = path.join(checkout, 'Assets/_Derived/Trees.meta');
  const created = makeMountPoints(r.value);
  assert.equal(fs.readFileSync(dst, 'utf8'), '');
  removeMountPoints(created, r.value);
  assert.equal(fs.existsSync(dst), false);
  assert.equal(fs.existsSync(path.join(checkout, 'Assets/_Derived/own.meta')), true);
});
