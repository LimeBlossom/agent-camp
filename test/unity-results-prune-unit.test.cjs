'use strict';
// Results pruning on the in-memory fs (mtimes, symlinks, removeTreeSync via the PruneFs seam). The real-disk twin stays in unity-results-prune.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { fakeBrokerFs } = require('../test-support/fake-broker-fs.cjs');

const { pruneUnityResults, unityResultsDirs, UNITY_RESULTS_MAX_AGE_MS } = loadTs('src/main/unityResultsPrune.ts');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 14);

function world() {
  const d = fakeBrokerFs();
  const touch = (p, ageMs, content = 'x') => { d.fs.mkdirSync(path.dirname(p)); d.fs.writeFileSync(p, content); age(p, ageMs); };
  const age = (p, ageMs) => { const t = (NOW - ageMs) / 1000; d.fs.utimesSync(p, t, t); };
  return { ...d, fs: { ...d.fs, removeTreeSync: d.fs.rmSync }, touch, age };
}

test('deletes runs whose newest file is past the cutoff, keeps the rest', () => {
  const w = world();
  const results = '/r/a/unity-results';
  w.touch(results + '/old/unity.log', 10 * DAY, '12345');
  w.touch(results + '/old/out/shot.png', 9 * DAY, 'abc');
  w.age(results + '/old/out', 9 * DAY); w.age(results + '/old', 9 * DAY);
  w.touch(results + '/mixed/unity.log', 30 * DAY);
  w.touch(results + '/mixed/late.txt', 2 * DAY);
  w.age(results + '/mixed', 30 * DAY);
  w.touch(results + '/fresh/result.json', 1 * DAY);
  const r = pruneUnityResults([results], NOW, UNITY_RESULTS_MAX_AGE_MS, false, w.fs);
  assert.deepEqual(r.deleted.map((x) => path.basename(x.path)), ['old']);
  assert.equal(r.freedBytes, 8);
  assert.equal(r.kept, 2);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(w.fs.readdirSync(results), ['fresh', 'mixed']);
});

test('a run just inside the window stays; just outside goes', () => {
  const w = world();
  const results = '/r/unity-results';
  w.touch(results + '/edge-in/f', UNITY_RESULTS_MAX_AGE_MS - 60_000);
  w.age(results + '/edge-in', UNITY_RESULTS_MAX_AGE_MS - 60_000);
  w.touch(results + '/edge-out/f', UNITY_RESULTS_MAX_AGE_MS + 60_000);
  w.age(results + '/edge-out', UNITY_RESULTS_MAX_AGE_MS + 60_000);
  const r = pruneUnityResults([results], NOW, UNITY_RESULTS_MAX_AGE_MS, false, w.fs);
  assert.deepEqual(r.deleted.map((x) => path.basename(x.path)), ['edge-out']);
});

test('dry run reports without deleting', () => {
  const w = world();
  const results = '/r/unity-results';
  w.touch(results + '/old/f', 20 * DAY);
  w.age(results + '/old', 20 * DAY);
  const r = pruneUnityResults([results], NOW, UNITY_RESULTS_MAX_AGE_MS, true, w.fs);
  assert.equal(r.deleted.length, 1);
  assert.ok(w.fs.existsSync(results + '/old/f'));
});

test('refuses a dir not named unity-results and skips symlinked runs', () => {
  const w = world();
  w.touch('/r/project/old/f', 20 * DAY);
  w.age('/r/project/old', 20 * DAY);
  w.fs.mkdirSync('/r/unity-results');
  w.fs.symlinkSync('/r/project/old', '/r/unity-results/link');
  const r = pruneUnityResults(['/r/project', '/r/unity-results'], NOW, UNITY_RESULTS_MAX_AGE_MS, false, w.fs);
  assert.equal(r.deleted.length, 0);
  assert.equal(r.errors.length, 1);
  assert.equal(r.kept, 1);
  assert.ok(w.fs.existsSync('/r/project/old/f'));
  assert.ok(w.fs.lstatSync('/r/unity-results/link').isSymbolicLink());
});

test('finds results dirs under the scratch root and the hive agents fallback', () => {
  const w = world();
  for (const d of ['/r/scratch/a1/unity-results', '/r/scratch/a2/other', '/r/hive/agents/a1/unity-results']) w.fs.mkdirSync(d);
  assert.deepEqual(unityResultsDirs('/r/hive', '/r/scratch', w.fs).sort(), ['/r/hive/agents/a1/unity-results', '/r/scratch/a1/unity-results']);
  assert.deepEqual(unityResultsDirs(null, '/r/missing', w.fs), []);
});
