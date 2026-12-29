'use strict';

// Card 3456: the gate reruns only the failing files once; a green rerun passes and leaves a suite-flake row,
// a persistent failure still goes to the baseline compare, and a must-pass file is never rerun or excused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');

const fail = (file, name, mustPass = false) => ({
  key: JSON.stringify([file, [name]]), label: file + ': ' + name, comparable: true, mustPass
});
const run = (failures) => ({ tests: 5, failed: failures.length, failures });

function gate(candidateFailures, rerunFailures, baseFailures = [], rerunPassed = candidateFailures.map((failure) => failure.key)) {
  clearBaselineRuns();
  const calls = { snapshots: [], reruns: [], flakes: [] };
  const options = {
    runSnapshot: async (repo, head) => {
      calls.snapshots.push(head);
      return run(head === 'base' ? baseFailures : candidateFailures);
    },
    rerunFiles: async (repo, head, files) => {
      calls.reruns.push(files);
      // The rerun saw these tests pass; one still red is read from its failure instead.
      return { ...run(rerunFailures), passed: rerunPassed };
    },
    onSuiteFlake: (flake) => calls.flakes.push(flake)
  };
  return { calls, go: () => runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, options) };
}

test('a flaky-then-pass file merges and writes a flake row, ignoring the base run', async () => {
  const g = gate([fail('test/a.test.cjs', 'x')], []);
  const result = await g.go();
  assert.equal(result.ok, true);
  assert.deepEqual(g.calls.reruns, [['test/a.test.cjs']]);
  assert.deepEqual(g.calls.flakes, [{ file: 'test/a.test.cjs', test: 'x', gateFlakes: 1, gateFileLevelOnly: false, gateIndex: 0, gateFiles: ['test/a.test.cjs'] }]);
  assert.equal(g.calls.snapshots[0], 'cand');
});

test('a persistent failure still declines through the baseline compare', async () => {
  const f = fail('test/a.test.cjs', 'x');
  const g = gate([f], [f]);
  const result = await g.go();
  assert.equal(result.ok, false);
  assert.deepEqual(g.calls.snapshots, ['cand', 'base']);
  assert.deepEqual(g.calls.flakes, []);
});

test('a must-pass file is never rerun or excused', async () => {
  const must = fail('test/camp-mcp-server-load.test.cjs', 'loads', true);
  const g = gate([must, fail('test/a.test.cjs', 'x')], []);
  const result = await g.go();
  assert.equal(result.ok, false);
  assert.deepEqual(g.calls.reruns, [['test/a.test.cjs']]);
  assert.deepEqual(g.calls.flakes, [{ file: 'test/a.test.cjs', test: 'x', gateFlakes: 1, gateFileLevelOnly: false, gateIndex: 0, gateFiles: ['test/a.test.cjs'] }]);
  assert.deepEqual(result.failing, [must.label]);
});

test('a rerun that crashes the file declines: a crash is not a green rerun', async () => {
  const f = fail('test/a.test.cjs', 'x');
  const crash = { key: JSON.stringify(['test/a.test.cjs', ['test/a.test.cjs']]), label: 'test/a.test.cjs (test file exited)', comparable: false, mustPass: false };
  const g = gate([f], [crash], [f]);
  await g.go();
  assert.deepEqual(g.calls.flakes, []);
  assert.deepEqual(g.calls.snapshots, ['cand', 'base']);
  assert.equal((await gate([f], [crash], []).go()).ok, false);
});

test('a rerun that reports no tests excuses nothing', async () => {
  const f = fail('test/a.test.cjs', 'x');
  clearBaselineRuns();
  const flakes = [];
  await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async () => run([f]),
    rerunFiles: async () => ({ tests: 0, failed: 0, failures: [] }),
    onSuiteFlake: (x) => flakes.push(x)
  });
  assert.deepEqual(flakes, []);
});

test('a throwing rerun falls through to the baseline compare', async () => {
  clearBaselineRuns();
  const f = fail('test/a.test.cjs', 'x');
  const snapshots = [];
  const result = await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async (repo, head) => { snapshots.push(head); return run([f]); },
    rerunFiles: async () => { throw new Error('boom'); }
  });
  assert.equal(result.ok, true, 'the base fails the same test');
  assert.deepEqual(snapshots, ['cand', 'base']);
});

test('the post-review re-suite refreshes evidence and logs flakes (moved head or target)', () => {
  const src = hiveSource();
  const lines = src.split('\n').filter((l) => l.includes('runCampMergeSuite(fresh'));
  assert.equal(lines.length, 1, 'the post-review re-suite site exists');
  for (const l of lines) {
    assert.match(l, /evidence = /, 'the re-suite result replaces the stale evidence');
    assert.match(l, /onSuiteFlake/, 'the re-suite logs its flakes');
  }
});

test('a file red on the target too does not stop a green rerun file from being excused', async () => {
  const flake = fail('test/a.test.cjs', 'x');
  const knownRed = fail('test/b.test.cjs', 'y');
  const g = gate([flake, knownRed], [knownRed], [knownRed]);
  const result = await g.go();
  assert.equal(result.ok, true, 'a is green on rerun and b fails on the base the same way');
  assert.deepEqual(g.calls.flakes, [{ file: 'test/a.test.cjs', test: 'x', gateFlakes: 1, gateFileLevelOnly: false, gateIndex: 0, gateFiles: ['test/a.test.cjs'] }]);
});

test('a rerun failure outside the rerun files excuses nothing', async () => {
  const flake = fail('test/a.test.cjs', 'x');
  const stray = { key: JSON.stringify(['', ['?']]), label: '?', comparable: false, mustPass: false };
  const g = gate([flake], [stray], [flake]);
  await g.go();
  assert.deepEqual(g.calls.flakes, []);
});

test('a rerun that counts failures it did not name excuses nothing', async () => {
  const flake = fail('test/a.test.cjs', 'x');
  clearBaselineRuns();
  const flakes = [];
  await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async () => run([flake]),
    rerunFiles: async () => ({ tests: 5, failed: 1, failures: [] }),
    onSuiteFlake: (x) => flakes.push(x)
  });
  assert.deepEqual(flakes, []);
});

test('one flaky file with four failing tests is one flake, not a load event', async () => {
  const g = gate(['a', 'b', 'c', 'd'].map((n) => fail('test/a.test.cjs', n)), []);
  assert.equal((await g.go()).ok, true);
  assert.equal(g.calls.flakes.length, 4);
  for (const f of g.calls.flakes) {
    assert.equal(f.gateFlakes, 1);
    assert.deepEqual(f.gateFiles, ['test/a.test.cjs']);
  }
});

test('file-level reds parsed from real runner events are flagged fileLevel and reach the flake callback', async () => {
  const { parseRun } = loadTs('src/main/campMergeSuite.ts');
  const ev = (o) => JSON.stringify({ nesting: 0, ...o });
  const out = [
    ev({ type: 'test:fail', name: '/r/test/t1.test.cjs', file: '/r/test/t1.test.cjs', failureType: 'testTimeoutFailure' }),
    ev({ type: 'test:fail', name: '/r/test/t2.test.cjs', file: '/r/test/t2.test.cjs', failureType: 'cancelledByParent', exitCode: 1 }),
    ev({ type: 'test:fail', name: 'x', file: '/r/test/t3.test.cjs', failureType: 'testCodeFailure' }),
    ev({ type: 'test:summary', counts: { tests: 3, failed: 3 } })
  ].join('\n');
  const parsed = parseRun('/r', out, 1);
  assert.deepEqual(parsed.failures.map((f) => f.fileLevel), [true, true, false]);
  clearBaselineRuns();
  const flakes = [];
  await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async () => ({ ...parsed, failures: parsed.failures.slice(0, 2).map((f) => ({ ...f, mustPass: false })) }),
    rerunFiles: async () => run([]),
    onSuiteFlake: (f) => flakes.push(f)
  });
  assert.equal(flakes.length, 2);
  assert.equal(flakes[0].gateFileLevelOnly, true);
  assert.equal(flakes[0].gateFlakes, 2);
});

// deflake-approved-merge-fixture: node names the file that called test(), which for a helper holds no tests.
const HELPER = "const test = require('node:test'); module.exports = (name, fn) => test(name, fn);";
const RED = "require('../test-support/h.cjs')('red', () => { throw new Error('boom'); });";
const OK = "require('../test-support/h.cjs')('ok', () => {});";

/** A repo whose base commit holds `base` and whose candidate holds `base` plus `candidate`, run through the real gate. */
async function realGate(t, base, candidate = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-helper-red-'));
  t.after(() => rmTree(repo));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const commit = (files) => {
    for (const [file, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), body);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'c');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const baseSha = commit({ 'test-support/h.cjs': HELPER, ...base });
  const sha = commit(candidate);
  const flakes = [];
  clearBaselineRuns();
  const result = await runCampMergeSuite({ repo, candidate: sha, base: baseSha }, { onSuiteFlake: (flake) => flakes.push(flake) });
  return { result, flakes };
}

test('a helper-registered red is declined and named under its test file', async (t) => {
  const { result, flakes } = await realGate(t, { 'test/a.test.cjs': OK }, { 'test/a.test.cjs': RED });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, ['test/a.test.cjs: red']);
  assert.deepEqual(result.files, ['test/a.test.cjs']);
  assert.deepEqual(flakes, [], 'no flake, so no deflake card');
});

test('a helper-registered red is not closed by a concurrent passing file', async (t) => {
  for (const [red, green] of [['test/a.test.cjs', 'test/b.test.cjs'], ['test/b.test.cjs', 'test/a.test.cjs']]) {
    const { result } = await realGate(t, { [red]: OK, [green]: OK }, { [red]: RED });
    assert.equal(result.ok, false);
    assert.deepEqual(result.failing, [red + ': red']);
  }
});

test('a failure with no test file is declined, never excused', async (t) => {
  const dies = RED + "require('../test-support/h.cjs')('dies', async () => { await new Promise(setImmediate); process.exit(3); });";
  const { result, flakes } = await realGate(t, { 'test/a.test.cjs': OK, 'test/b.test.cjs': OK }, { 'test/a.test.cjs': dies });
  assert.equal(result.ok, false);
  assert.match(result.failing.join(), /^test-support\/h\.cjs: red \(no test file can be tied to it/);
  assert.equal(result.files, undefined, 'a bisect must not narrow to the helper');
  assert.deepEqual(flakes, []);
});

test('a helper-registered flake that goes green on the rerun is excused under its test file', async (t) => {
  // Outside the snapshot and the run's TMPDIR, so the first run's marker is still there for the rerun.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'md-helper-flake-'));
  t.after(() => rmTree(scratch));
  const marker = JSON.stringify(path.join(scratch, 'ran'));
  const flaky = `const { describe } = require('node:test'); const fs = require('node:fs');
describe('group', () => require('../test-support/h.cjs')('red', () => {
  if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ''); throw new Error('boom'); }
}));`;
  const { result, flakes } = await realGate(t, { 'test/a.test.cjs': OK }, { 'test/a.test.cjs': flaky });
  assert.equal(result.ok, true, result.reason);
  assert.match(result.line, /1 flaky, green on rerun/);
  assert.deepEqual(flakes.map((flake) => [flake.file, flake.test]), [['test/a.test.cjs', 'group > red']]);
});

test('a helper-registered red on base is reported under its test file', async (t) => {
  const { result, flakes } = await realGate(t, { 'test/a.test.cjs': RED });
  assert.equal(result.ok, true, result.reason);
  assert.match(result.line, /also failing on target/);
  assert.deepEqual(result.reds.map((red) => [red.file, red.rerun]), [['test/a.test.cjs', 'red']]);
  assert.deepEqual(flakes, []);
});

test('a rerun that runs no failed test by name is not a pass', async () => {
  const g = gate([fail('test/a.test.cjs', 'x')], [], [], []);
  const result = await g.go();
  assert.equal(result.ok, false);
  assert.deepEqual(g.calls.flakes, []);
});
