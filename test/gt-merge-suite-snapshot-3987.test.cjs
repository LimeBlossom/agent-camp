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
const { runGtSnapshot, gtLanesFor } = loadTs('src/main/gtMergeSuite.ts');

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
  return { repo, git, commit, first, second, deps, runs };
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
