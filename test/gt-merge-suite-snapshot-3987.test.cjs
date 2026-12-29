'use strict';

// Card task-20261211014931-3987 (integration residue of gt-merge-suite-3987): real git, a fake dotnet on PATH and the disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

// Review send-back 1, item 3: the gate keeps one worktree per repo, so the Library is copied once and every later
// snapshot reuses what Unity imported there. A fake dotnet on PATH stands in for the Core lane.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const { runGtSnapshot, gtLanesFor, gtGateRoot } = loadTs('src/main/gtMergeSuite.ts');
const { gitignoredAssetMounts } = loadTs('src/main/unityAssetMounts.ts');

const GREEN_TRX = '<TestRun><Results><UnitTestResult testName="Core.Tests.Ok" outcome="Passed" /></Results><ResultSummary outcome="Completed"><Counters total="1" executed="1" passed="1" failed="0" /></ResultSummary></TestRun>';
const GREEN_NUNIT = '<test-run id="2" testcasecount="1" result="Passed" total="1" passed="1" failed="0" skipped="0"></test-run>';

function snapshotFloor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-snapshot-'));
  t.after(() => rmTree(home));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\nfor a in "$@"; do case "$a" in "trx;LogFileName="*) printf '%s' '${GREEN_TRX}' > "${'$'}{a#trx;LogFileName=}";; esac; done\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const repo = path.join(home, 'wwr');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };
  const commit = (name, text) => { fs.writeFileSync(path.join(repo, name), text); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'master');
  const first = commit('.gitignore', 'Library/\n');
  const second = commit('b.txt', 'b\n');
  fs.mkdirSync(path.join(repo, 'Library'));
  fs.writeFileSync(path.join(repo, 'Library', 'from-repo'), 'seed\n');
  const runs = [];
  let active = 0;
  const deps = { scratchRoot: path.join(home, 'scratch'), runEditMode: async (project, resultsXml) => {
    active++;
    runs.push({ project, overlapped: active > 1, seeded: fs.existsSync(path.join(project, 'Library', 'from-repo')), imported: fs.existsSync(path.join(project, 'Library', 'imported')), hasB: fs.existsSync(path.join(project, 'b.txt')) });
    fs.writeFileSync(path.join(project, 'Library', 'imported'), 'imported\n'); // what a Unity import leaves behind
    fs.writeFileSync(path.join(project, 'stray.txt'), 'left by the run\n');
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(resultsXml, GREEN_NUNIT);
    active--;
    return { log: '' };
  } };
  fs.mkdirSync(deps.scratchRoot);
  return { repo, git, commit, first, second, deps, runs, dotnet: path.join(bin, 'dotnet') };
}

test('snapshots of one repo share one gate worktree: the Library is copied once and reused', async (t) => {
  const f = snapshotFloor(t);
  const one = await runGtSnapshot(f.repo, f.first, f.deps);
  assert.equal(one.core.tests, 1);
  assert.equal(one.editMode.tests, 1);
  fs.writeFileSync(path.join(f.repo, 'Library', 'from-repo'), 'changed after the first copy\n');
  await runGtSnapshot(f.repo, f.second, f.deps);
  await runGtSnapshot(f.repo, f.first, f.deps);
  assert.equal(new Set(f.runs.map((r) => r.project)).size, 1, 'one gate worktree');
  assert.deepEqual(f.runs.map((r) => r.seeded), [true, true, true]);
  assert.deepEqual(f.runs.map((r) => r.imported), [false, true, true], 'later runs reuse the imported Library');
  assert.deepEqual(f.runs.map((r) => r.hasB), [false, true, false], 'each run sees its own head');
  assert.equal(fs.readFileSync(path.join(f.runs[0].project, 'Library', 'from-repo'), 'utf8'), 'seed\n', 'the Library was not copied again');
  assert.equal(fs.existsSync(path.join(f.runs[0].project, 'stray.txt')), true, 'this run just wrote it');
  assert.equal(f.git('worktree', 'list').split('\n').length, 2, 'the repo and its one gate worktree');
  assert.equal(f.git('status', '--porcelain', '--untracked-files=no'), '', 'the live checkout is untouched');
});

const gateTree = (f) => f.runs[0].project;
const libraryOf = (f) => path.join(gateTree(f), 'Library');

test('a symlinked repo Library gives the gate tree a real folder of its own', async (t) => {
  const f = snapshotFloor(t);
  const real = path.join(f.repo, '..', 'elsewhere');
  fs.renameSync(path.join(f.repo, 'Library'), real);
  fs.symlinkSync(real, path.join(f.repo, 'Library'));
  await runGtSnapshot(f.repo, f.first, f.deps);
  assert.equal(fs.lstatSync(libraryOf(f)).isDirectory(), true, 'a folder, not a link');
  assert.equal(fs.readFileSync(path.join(libraryOf(f), 'from-repo'), 'utf8'), 'seed\n');
  assert.equal(fs.existsSync(path.join(real, 'imported')), false, 'the gate run wrote its own Library');

  // A gate tree an earlier Camp left holding the link is repaired.
  fs.rmSync(libraryOf(f), { recursive: true });
  fs.symlinkSync(real, libraryOf(f));
  await runGtSnapshot(f.repo, f.second, f.deps);
  assert.equal(fs.lstatSync(libraryOf(f)).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(real, 'imported')), false);
});

test('a gate copy takes the quiet snapshot when Unity has the repo open, and holds it for the copy only', async (t) => {
  const f = snapshotFloor(t);
  const snapshot = path.join(f.repo, '..', 'snapshot-Library');
  fs.mkdirSync(snapshot);
  fs.writeFileSync(path.join(snapshot, 'from-snapshot'), 'quiet\n');
  let held = 0;
  const holdQuietLibrary = (repo) => {
    assert.equal(repo, f.repo);
    held++;
    return { library: snapshot, release: () => { held--; } };
  };
  await runGtSnapshot(f.repo, f.first, { ...f.deps, holdQuietLibrary });
  assert.equal(fs.readFileSync(path.join(libraryOf(f), 'from-snapshot'), 'utf8'), 'quiet\n');
  assert.equal(fs.existsSync(path.join(libraryOf(f), 'from-repo')), false, 'the live Library was not read');
  assert.equal(held, 0, 'released after the copy');
});

// The carry check builds Core in the gate tree. It reads no Library, so it must not copy the live one.
test('a Core build copies no Library, and the next full run still gets one', async (t) => {
  const f = snapshotFloor(t);
  const tree = path.join(gtGateRoot(f.deps.scratchRoot, f.repo), 'tree');
  await runGtSnapshot(f.repo, f.first, f.deps, undefined, 'core-build');
  assert.equal(fs.existsSync(path.join(tree, 'Library')), false);
  await runGtSnapshot(f.repo, f.second, f.deps);
  assert.equal(f.runs[0].seeded, true);
});

test('a Library copy that stops part way is never used by a later run', async (t) => {
  const f = snapshotFloor(t);
  const stuck = path.join(path.dirname(f.repo), 'stuck');
  fs.mkdirSync(stuck);
  fs.writeFileSync(path.join(stuck, 'from-stopped-copy'), 'part\n');
  fs.writeFileSync(path.join(stuck, 'unreadable'), 'x\n', { mode: 0 });
  const holdQuietLibrary = () => ({ library: stuck, release: () => {} });
  await assert.rejects(runGtSnapshot(f.repo, f.first, { ...f.deps, holdQuietLibrary }));
  await runGtSnapshot(f.repo, f.first, f.deps);
  const project = f.runs[0].project;
  assert.equal(f.runs[0].seeded, true, 'copied again, whole');
  assert.equal(fs.existsSync(path.join(project, 'Library', 'from-stopped-copy')), false);
});

test('snapshots of one repo run one at a time in the shared worktree', async (t) => {
  const f = snapshotFloor(t);
  await Promise.all([runGtSnapshot(f.repo, f.first, f.deps), runGtSnapshot(f.repo, f.second, f.deps)]);
  assert.deepEqual(f.runs.map((r) => r.overlapped), [false, false]);
  assert.deepEqual(f.runs.map((r) => r.hasB), [false, true], 'the second head had a clean checkout of its own');
});

test('a failed snapshot does not block the next one on the same repo', async (t) => {
  const f = snapshotFloor(t);
  await assert.rejects(runGtSnapshot(f.repo, 'f'.repeat(40), f.deps));
  const next = await runGtSnapshot(f.repo, f.second, f.deps);
  assert.equal(next.editMode.tests, 1);
});

test('a Core lane that ends without a verdict stops the EditMode run and names Core as the cause', async (t) => {
  const f = snapshotFloor(t);
  let stopped = false;
  const runEditMode = (_project, _xml, signal) => new Promise((_resolve, reject) => {
    const stop = () => { stopped = true; reject(new Error('EditMode cancelled')); };
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
  // A dotnet that never exits: the green fake can finish before a short timer fires on a busy machine.
  fs.writeFileSync(f.dotnet, '#!/bin/sh\nexec tail -f /dev/null\n');
  await assert.rejects(runGtSnapshot(f.repo, f.second, { ...f.deps, runEditMode, coreTimeoutMs: 1 }), /timed out/);
  assert.equal(stopped, true);
});

test('an EditMode lane that ends without a verdict is the cause reported, not the Core lane it stopped', async (t) => {
  const f = snapshotFloor(t);
  await assert.rejects(runGtSnapshot(f.repo, f.second, { ...f.deps, runEditMode: () => Promise.reject(new Error('no slot')) }), /no slot/);
});

test('a Core-only snapshot runs dotnet and never asks Unity', async (t) => {
  const f = snapshotFloor(t);
  const run = await runGtSnapshot(f.repo, f.second, f.deps, undefined, 'core');
  assert.equal(run.core.tests, 1);
  assert.equal(run.editMode, null);
  assert.deepEqual(run.compileErrors, []);
  assert.equal(f.runs.length, 0, 'runEditMode was not called');
});

test('gtLanesFor reads the real diff: Core source alone is core, anything under Assets is all', (t) => {
  const f = snapshotFloor(t);
  fs.mkdirSync(path.join(f.repo, 'Core'));
  const core = f.commit('Core/Unit.cs', 'class Unit {}\n');
  fs.mkdirSync(path.join(f.repo, 'Assets'));
  const assets = f.commit('Assets/Board.cs', 'class Board {}\n');
  assert.equal(gtLanesFor({ repo: f.repo, base: f.second, candidate: core }), 'core');
  assert.equal(gtLanesFor({ repo: f.repo, base: core, candidate: assets }), 'all');
  assert.equal(gtLanesFor({ repo: f.repo, base: f.second, candidate: assets }), 'all');
});

// Card 575: the gate tree holds only the tracked .meta of a gitignored vendor folder, so the broker mounted the
// main checkout's folder writable and the gate waited on every run that shared it. The gate now copies it in first.
function vendorFloor(t) {
  const f = snapshotFloor(t);
  const vendor = path.join(f.repo, 'Assets', 'Vendor');
  fs.mkdirSync(path.join(vendor, 'sub'), { recursive: true });
  const write = (rel, text) => fs.writeFileSync(path.join(vendor, rel), text);
  write('a.png', 'art\n');
  write('a.png.meta', 'guid: tracked\n');
  write('sub/b.png', 'more art\n');
  write('sub/b.png.meta', 'guid: b\n');
  fs.appendFileSync(path.join(f.repo, '.gitignore'), '/Assets/Vendor/\n');
  f.git('add', '.gitignore');
  f.git('add', '-f', 'Assets/Vendor/a.png.meta', 'Assets/Vendor/sub/b.png.meta');
  f.git('commit', '-qm', 'vendor metas');
  const head = f.git('rev-parse', 'HEAD');
  const assets = { source: f.repo, folders: ['Assets/Vendor'] };
  return { ...f, vendor, write, head, assets };
}

test('the gate tree gets its own copy of the vendor files, so its EditMode run mounts nothing from the main checkout', async (t) => {
  const f = vendorFloor(t);
  const seen = [];
  const deps = { ...f.deps, vendorAssets: () => f.assets, runEditMode: async (project, resultsXml, ...rest) => {
    const read = (rel) => { try { return fs.readFileSync(path.join(project, 'Assets', 'Vendor', rel), 'utf8'); } catch { return null; } };
    const mounts = gitignoredAssetMounts(project, f.assets);
    seen.push({ a: read('a.png'), b: read('sub/b.png'), meta: read('a.png.meta'), mounts: mounts.ok ? mounts.value : mounts.reason });
    return f.deps.runEditMode(project, resultsXml, ...rest);
  } };
  await runGtSnapshot(f.repo, f.head, deps);
  assert.deepEqual(seen[0], { a: 'art\n', b: 'more art\n', meta: 'guid: tracked\n', mounts: [] });

  // A vendor file changed in the main checkout reaches the next run; the tracked .meta of the head stays.
  f.write('a.png', 'art, drawn again\n');
  f.write('a.png.meta', 'guid: edited, not committed\n');
  await runGtSnapshot(f.repo, f.head, deps);
  assert.deepEqual(seen[1], { a: 'art, drawn again\n', b: 'more art\n', meta: 'guid: tracked\n', mounts: [] });
  assert.equal(fs.readFileSync(path.join(f.vendor, 'a.png'), 'utf8'), 'art, drawn again\n', 'the main checkout is only read');
});

// Card 575: a slow suite could not be explained from the log, because no phase had a time.
test('a snapshot reports its phases, and hands the reporter to the EditMode lane', async (t) => {
  const f = snapshotFloor(t);
  const events = [];
  const onPhase = ({ phase, state }) => events.push(phase + ' ' + state);
  const deps = { ...f.deps, onPhase, vendorAssets: () => ({ source: path.join(f.repo, 'gone'), folders: ['Assets/Vendor'] }), runEditMode: async (project, resultsXml, signal, report) => {
    report?.({ phase: 'unity-run', state: 'start' });
    return f.deps.runEditMode(project, resultsXml, signal);
  } };
  const run = await runGtSnapshot(f.repo, f.first, deps);
  assert.equal(run.editMode.tests, 1, 'a seed with nothing to copy from never fails the gate');
  for (const phase of ['checkout', 'seed', 'core']) {
    assert.ok(events.indexOf(phase + ' start') >= 0 && events.indexOf(phase + ' end') > events.indexOf(phase + ' start'), phase + ' in ' + events.join(', '));
  }
  assert.ok(events.includes('unity-run start'), events.join(', '));
});
