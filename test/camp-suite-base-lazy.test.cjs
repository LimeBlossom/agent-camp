'use strict';

require('../test-support/fixture-identity.cjs');

// Card camp-gate-suite-load-isolation: one gate job runs one suite at a time. The base run starts only once the candidate
// and its rerun are still red, and it runs only the files that are red.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');
const RUN_MS = 15;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (file, name, mustPass = false) => ({ key: JSON.stringify([file, [name]]), label: file + ': ' + name, comparable: true, mustPass });
const run = (failures) => ({ tests: 5, failed: failures.length, failures });

/** A faked gate that records each run in start order, the files the base run was given, and the most runs in flight at once. */
function gate({ candidate, rerun, base = [] }) {
  clearBaselineRuns();
  const calls = { started: [], baseFiles: [], peak: 0 };
  let active = 0;
  const timed = async (name, result) => {
    calls.started.push(name);
    active += 1;
    calls.peak = Math.max(calls.peak, active);
    await sleep(RUN_MS);
    active -= 1;
    return run(result);
  };
  const options = {
    runSnapshot: (repo, head, signal, files) => {
      if (head === 'base') calls.baseFiles.push(files);
      return timed(head, head === 'base' ? base : candidate);
    },
    // The rerun saw every candidate test pass; one still red is read from its failure instead.
    ...(rerun ? { rerunFiles: async () => ({ ...await timed('rerun', rerun), passed: candidate.map((failure) => failure.key) }) } : {})
  };
  return { calls, go: (plan = { repo: '/r', candidate: 'cand', base: 'base' }) => runCampMergeSuite(plan, options) };
}

test('a green candidate never starts a base run', async () => {
  const g = gate({ candidate: [] });
  assert.equal((await g.go()).ok, true);
  await sleep(RUN_MS * 2);
  assert.deepEqual(g.calls.started, ['cand']);
});

test('a candidate whose failures all pass on rerun never starts a base run', async () => {
  const g = gate({ candidate: [fail('test/a.test.cjs', 'x')], rerun: [] });
  assert.equal((await g.go()).ok, true);
  await sleep(RUN_MS * 2);
  assert.deepEqual(g.calls.started, ['cand', 'rerun']);
  assert.equal(g.calls.peak, 1);
});

test('a still-red candidate runs candidate, rerun and base one after another, and the base gets only the red files', async () => {
  const a = fail('test/a.test.cjs', 'x');
  const b = fail('test/b.test.cjs', 'y');
  const g = gate({ candidate: [a, b], rerun: [a, b], base: [a, b] });
  const result = await g.go();
  assert.equal(result.ok, true, 'both also fail on the base');
  assert.deepEqual(g.calls.started, ['cand', 'rerun', 'base']);
  assert.equal(g.calls.peak, 1, 'no two suite runs of one job overlap');
  assert.deepEqual(g.calls.baseFiles, [['test/a.test.cjs', 'test/b.test.cjs']]);
});

test('a candidate red only in a must-pass file declines without a base run', async () => {
  const must = fail('test/camp-mcp-server-load.test.cjs', 'loads', true);
  const g = gate({ candidate: [must], rerun: [] });
  const result = await g.go();
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [must.label]);
  assert.deepEqual(g.calls.started, ['cand']);
});

test('one base run is shared by candidates red in the same files, and a different file set runs its own', async () => {
  const a = fail('test/a.test.cjs', 'x');
  const b = fail('test/b.test.cjs', 'y');
  clearBaselineRuns();
  const baseFiles = [];
  const reds = { cand1: [a], cand2: [a], cand3: [b] };
  const runSnapshot = async (repo, head, signal, files) => {
    if (head === 'base') { baseFiles.push(files); return run([a, b].filter((f) => files.includes(JSON.parse(f.key)[0]))); }
    return run(reds[head]);
  };
  for (const candidate of Object.keys(reds)) {
    assert.equal((await runCampMergeSuite({ repo: '/r', candidate, base: 'base' }, { runSnapshot })).ok, true);
  }
  assert.deepEqual(baseFiles, [['test/a.test.cjs'], ['test/b.test.cjs']]);
});

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

test('real gate: a test file that is green on the candidate runs once, not again on the base', async (t) => {
  clearBaselineRuns();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-baselazy-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  const marks = path.join(tmp, 'marks');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'test/red.test.cjs', "require('node:test')('red on both', () => { throw new Error('red'); });\n");
  commit(repo, 'test/green.test.cjs', `require('node:test')('green', () => { require('node:fs').appendFileSync(${JSON.stringify(marks)}, 'ran\\n'); });\n`);
  const base = git('-C', repo, 'rev-parse', 'HEAD');
  commit(repo, 'feature.txt', 'feature\n');
  const candidate = git('-C', repo, 'rev-parse', 'HEAD');
  const result = await runCampMergeSuite({ repo, candidate, base });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.line, /also failing on target/);
  assert.equal(fs.readFileSync(marks, 'utf8'), 'ran\n', 'the green file ran in the candidate suite only');
});

test('real gate: a red test file the candidate added, absent on the base, declines by name instead of failing the base run', async (t) => {
  clearBaselineRuns();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-basenew-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'test/red.test.cjs', "require('node:test')('red on both', () => { throw new Error('red'); });\n");
  const base = git('-C', repo, 'rev-parse', 'HEAD');
  commit(repo, 'test/new.test.cjs', "require('node:test')('new and red', () => { throw new Error('new'); });\n");
  const candidate = git('-C', repo, 'rev-parse', 'HEAD');
  const result = await runCampMergeSuite({ repo, candidate, base });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.deepEqual(result.failing, ['test/new.test.cjs: new and red']);
});

test('real gate: absent on base is not red on base, a failing test the branch adds to a file the base has declines', async (t) => {
  clearBaselineRuns();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-basename-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  const red = "const test = require('node:test');\ntest('red on both', () => { throw new Error('red'); });\n";
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'test/red.test.cjs', red);
  const base = git('-C', repo, 'rev-parse', 'HEAD');
  commit(repo, 'test/red.test.cjs', red + "test('branch only', () => { throw new Error('new'); });\n");
  const candidate = git('-C', repo, 'rev-parse', 'HEAD');
  const result = await runCampMergeSuite({ repo, candidate, base });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.deepEqual(result.failing, ['test/red.test.cjs: branch only']);
  assert.equal(result.redOnTarget, undefined, 'a test the base does not have is not red on the base');
});
