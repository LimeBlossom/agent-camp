'use strict';
// Checkouts with no Library of their own run on one shared snapshot and keep only their own changes.

const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const loadTs = require('../test-support/load-ts.cjs');

const { SharedLibraries, withSharedLayer } = loadTs('src/main/sharedLibrary.ts');
const { UnityBroker, runQuietVerdict } = loadTs('src/main/unityBroker.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-23T12:00:00Z');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const list = (dir) => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };

function writeLibrary(checkout, id) {
  const lib = path.join(checkout, 'Library');
  fs.mkdirSync(path.join(lib, 'Artifacts'), { recursive: true });
  for (const [n, v] of [['ArtifactDB', id], ['SourceAssetDB', id], ['id', id], ['burst.pid', '12'], ['Artifacts/a', id]]) fs.writeFileSync(path.join(lib, n), v);
  fs.mkdirSync(path.join(lib, 'PlayerDataCache'), { recursive: true });
}

/** A repo with a warm main checkout and bare worktree folders. The mount probe is faked; copies are real. */
function setup(t, over = {}) {
  const home = fs.realpathSync(makeTempDir(t, 'md-shared-lib-'));
  const main = path.join(home, 'Main');
  writeLibrary(main, 'v1');
  const root = path.join(home, 'store');
  const s = { home, main, root, now: T0, days: 7, open: new Set(), logs: [], probe: 0, probes: [], copies: 0 };
  s.checkout = (name) => { const p = path.join(home, name); fs.mkdirSync(p, { recursive: true }); return p; };
  s.make = () => new SharedLibraries({
    root: () => root, refreshDays: () => s.days, mainCheckout: (p) => (p === main ? null : main), sources: () => [main],
    unityOpen: (p) => s.open.has(p), log: (e) => s.logs.push(e), now: () => s.now, freeBytes: () => 2 ** 40,
    exec: async (file, args) => {
      if (file === 'unshare') { s.probes.push(args); return s.probe; }
      s.copies++;
      const r = spawnSync(file, args);
      s.afterCopy?.();
      return r.status;
    },
    ...over
  });
  s.lib = s.make();
  s.bases = () => list(path.join(root, 'bases')).flatMap((r) => list(path.join(root, 'bases', r)));
  s.layers = () => list(path.join(root, 'layers'));
  s.reasons = () => s.logs.map((l) => l.reason).filter(Boolean).join('\n');
  return s;
}

test('two checkouts with no Library share one snapshot and one copy, each with its own changes folder', async (t) => {
  const s = setup(t);
  const [a, b] = await Promise.all([s.lib.acquire(s.checkout('A')), s.lib.acquire(s.checkout('B'))]);
  assert.equal(s.copies, 1, 'the second checkout waited for the first copy');
  assert.equal(a.base, b.base);
  assert.notEqual(a.upper, b.upper);
  assert.equal(read(a.base, 'Artifacts', 'a'), 'v1');
  assert.deepEqual(list(a.base), ['ArtifactDB', 'Artifacts', 'SourceAssetDB', 'id'], 'no pid files or player-build data');
  assert.ok(fs.existsSync(path.join(s.home, 'A', 'Library')), 'the mount point exists');
});

test('a checkout with its own Library, a linked Library, or no main checkout is left alone', async (t) => {
  const s = setup(t);
  writeLibrary(s.checkout('Own'), 'own');
  assert.equal(await s.lib.acquire(path.join(s.home, 'Own')), null);
  fs.symlinkSync(path.join(s.home, 'Main', 'Library'), path.join(s.checkout('Linked'), 'Library'));
  assert.equal(await s.lib.acquire(path.join(s.home, 'Linked')), null);
  assert.equal(await s.lib.acquire(s.main), null);
  assert.equal(s.copies, 0);
});

test('no snapshot is kept when Unity has the source open or writes to it during the copy', async (t) => {
  const s = setup(t);
  s.open.add(s.main);
  assert.equal(await s.lib.acquire(s.checkout('A')), null);
  assert.equal(s.copies, 0);
  s.open.clear();
  s.afterCopy = () => fs.writeFileSync(path.join(s.main, 'Library', 'ArtifactDB'), 'changed mid-copy');
  assert.equal(await s.lib.acquire(s.checkout('A')), null);
  assert.match(s.reasons(), /Unity opened .* during the copy/);
  assert.deepEqual(s.bases(), [], 'the torn copy is gone');
});

test('a mount that fails, a full drive or an unusable path runs without sharing', async (t) => {
  const s = setup(t);
  s.probe = 32;
  assert.equal(await s.lib.acquire(s.checkout('A')), null);
  assert.match(s.reasons(), /overlay mount failed \(exit 32\)/);
  const full = setup(t, { freeBytes: () => 1024 });
  assert.equal(await full.lib.acquire(full.checkout('A')), null);
  assert.match(full.reasons(), /GB free/);
  const odd = setup(t, { root: () => '/x:y' });
  assert.equal(await odd.lib.acquire(odd.checkout('A')), null);
  const off = setup(t);
  off.days = 0;
  assert.equal(await off.lib.acquire(off.checkout('A')), null);
  assert.equal(off.copies, 0);
});

test('a replaced snapshot stays while a run uses it, then goes with the layers made on it', async (t) => {
  const s = setup(t);
  const A = s.checkout('A');
  const first = await s.lib.acquire(A);
  s.now += 8 * DAY;
  writeLibrary(s.main, 'v2');
  const b = await s.lib.acquire(s.checkout('B'));
  assert.equal(b.base, first.base, 'a stale snapshot still serves the run that found it stale');
  while (s.bases().filter((n) => !n.startsWith('.')).length < 2) await new Promise((r) => setImmediate(r));
  s.lib.release(path.join(s.home, 'B'));
  await s.lib.sweep();
  assert.ok(fs.existsSync(first.base), 'A still runs on the old snapshot');
  s.lib.release(A);
  s.open.add(A);
  await s.lib.sweep();
  assert.ok(fs.existsSync(first.base), 'a run adopted from an earlier Camp counts too');
  s.open.clear();
  await s.lib.sweep();
  assert.equal(fs.existsSync(first.base), false);
  assert.equal(s.bases().length, 1);
  assert.equal(read((await s.lib.acquire(A)).base, 'id'), 'v2');
});

test('a held snapshot outlives a newer one and the sweep, until it is released', async (t) => {
  const s = setup(t);
  const A = s.checkout('A');
  await s.lib.acquire(A);
  s.lib.release(A);
  fs.rmSync(A, { recursive: true });
  const hold = s.lib.holdNewest(s.main);
  assert.equal(read(hold.library, 'id'), 'v1');
  s.now += 8 * DAY;
  writeLibrary(s.main, 'v2');
  await s.lib.acquire(s.checkout('B'));
  while (s.bases().filter((n) => !n.startsWith('.')).length < 2) await new Promise((r) => setImmediate(r));
  s.lib.release(path.join(s.home, 'B'));
  fs.rmSync(path.join(s.home, 'B'), { recursive: true });
  await s.lib.sweep();
  assert.ok(fs.existsSync(hold.library), 'held through the sweep');
  hold.release();
  await s.lib.sweep();
  assert.equal(fs.existsSync(hold.library), false);
  assert.equal(setup(t).lib.holdNewest('/nowhere'), null, 'no snapshot, nothing to hold');
});

test('the broker offers the gate a snapshot only while Unity has the repo open', async (t) => {
  const s = setup(t);
  const A = s.checkout('A');
  await s.lib.acquire(A);
  let open = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => path.join(s.home, 'hive'), agent: () => null, notify: () => {}, log: () => {},
    sharedLibraryRoot: () => s.root, unityProcesses: () => open
  }));
  assert.equal(broker.holdGateLibrary(s.main), null, 'a closed repo is copied as before');
  open = [{ pid: 1, projectPath: s.main }];
  const hold = broker.holdGateLibrary(s.main);
  assert.equal(read(hold.library, 'id'), 'v1');
  hold.release();
});

test('the sweep drops the layer of a removed checkout and what a dead Camp left half made', async (t) => {
  const s = setup(t);
  const A = s.checkout('A');
  const layer = await s.lib.acquire(A);
  s.lib.release(A);
  fs.mkdirSync(path.join(layer.work, 'work'));
  fs.chmodSync(path.join(layer.work, 'work'), 0); // as the kernel leaves it
  const repo = path.join(s.root, 'bases', list(path.join(s.root, 'bases'))[0]);
  fs.mkdirSync(path.join(repo, '.building-000001766491200000-1-1', 'Library'), { recursive: true });
  await s.lib.sweep();
  assert.equal(s.layers().length, 1, 'the checkout is still there');
  assert.equal(s.bases().length, 1, 'the half copy is gone, the snapshot stays');
  fs.rmSync(A, { recursive: true });
  await s.lib.sweep();
  assert.deepEqual(s.layers(), []);
});

test('the hung-run check watches the layer, where a shared run writes', (t) => {
  const home = makeTempDir(t, 'md-shared-quiet-');
  const project = path.join(home, 'p'); const results = path.join(home, 'r'); const upper = path.join(home, 'upper');
  for (const d of [project, results, upper]) fs.mkdirSync(d);
  const start = T0; const now = T0 + 60 * 60_000;
  fs.writeFileSync(path.join(results, 'owner.json'), JSON.stringify({ library: upper }));
  fs.writeFileSync(path.join(upper, 'ArtifactDB'), 'x');
  const old = new Date(T0);
  for (const f of [path.join(results, 'owner.json'), path.join(upper, 'ArtifactDB'), upper]) fs.utimesSync(f, old, old);
  assert.equal(runQuietVerdict(results, project, start, now, 0, 15), 'stall');
  fs.utimesSync(path.join(upper, 'ArtifactDB'), new Date(now), new Date(now));
  assert.equal(runQuietVerdict(results, project, start, now, 0, 15), null);
});

test('the shared Library settings are read live', () => {
  let cfg = { unitySharedLibraryRoot: '/fast', unitySharedLibraryRefreshDays: 3 };
  const deps = unityBrokerConfigDeps(() => cfg);
  assert.equal(deps.sharedLibraryRoot(), '/fast');
  cfg = { unitySharedLibraryRefreshDays: 0 };
  assert.equal(deps.sharedLibraryRoot(), undefined);
  assert.equal(deps.sharedLibraryRefreshDays(), 0);
});

/** Whether this sandbox may mount an overlay at all. */
function canMount(t) {
  const d = makeTempDir(t, 'md-ov-probe-');
  for (const n of ['base', 'upper', 'work', 'mnt']) fs.mkdirSync(path.join(d, n));
  const c = withSharedLayer({ base: path.join(d, 'base'), upper: path.join(d, 'upper'), work: path.join(d, 'work'), mnt: path.join(d, 'mnt') }, 'true', []);
  return spawnSync(c.file, c.args).status === 0;
}

test('a brokered run reads the shared Library, writes only to its layer and reuses it next time', async (t) => {
  if (process.platform !== 'linux' || !canMount(t)) return t.skip('no overlay mounts here');
  const home = fs.realpathSync(makeTempDir(t, 'md-shared-run-'));
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore' });
  const ws = path.join(home, 'ws'); const main = path.join(ws, 'Main'); const wt = path.join(ws, 'A');
  fs.mkdirSync(path.join(main, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(main, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  fs.writeFileSync(path.join(main, '.gitignore'), 'Library*\n');
  git(main, 'init', '-q'); git(main, 'add', '.');
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  git(main, 'worktree', 'add', '-q', '--detach', wt);
  writeLibrary(main, 'v1');
  const queue = path.join(home, 'hive', 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  // Stands in for bwrap: hands Unity the folder bound over the project's Library.
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do case "$1 $3" in "--bind "*/Library) export LIB="$2";; esac; shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\ncat "$LIB/id" > "$MD_UNITY_OUT/saw"\necho changed > "$LIB/id"\necho import >> "$LIB/Artifacts/a"\nexit 0\n', { mode: 0o755 });
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => path.join(home, 'hive'), agent: () => ({ unity: true, cwd: ws, extraDirs: [] }), notify: () => {}, log: (e) => logs.push(e),
    editorRoot: () => path.join(home, 'Editor'), resultsRoot: () => path.join(home, 'scratch'), bwrapPath: bwrap, home: path.join(home, 'userhome'),
    killGraceSec: 1, agentCooldownSec: () => 0, unityProcesses: () => [], packageCacheSource: () => null,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {}, watch: () => {} })
  }));
  const run = async (id) => {
    const f = path.join(queue, id + '.json');
    fs.writeFileSync(f, JSON.stringify({ project: wt, args: ['-quit'] }));
    const out = await broker.handle('a1', f);
    assert.equal(out.result.ok, true, out.result.reason);
    return read(path.dirname(out.resultPath), 'saw').trim();
  };
  assert.equal(await run('r1'), 'v1', JSON.stringify(logs));
  assert.equal(await run('r2'), 'changed', 'the second run starts from what the first one imported');
  const base = logs.find((l) => l.kind === 'unity-shared-library-in').base;
  assert.equal(read(base, 'id'), 'v1', 'the snapshot never changes');
  assert.equal(read(base, 'Artifacts', 'a'), 'v1');
  assert.equal(read(main, 'Library', 'id'), 'v1');
  assert.deepEqual(list(path.join(wt, 'Library')), [], 'nothing lands in the checkout');
});
