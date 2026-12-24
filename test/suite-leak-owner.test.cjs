'use strict';

require('../test-support/fixture-identity.cjs');

/** The gate refuses a branch over a leaked temp folder only when that branch caused it, and names the test file that left it.
 *  Cards 708 and 585 were declined over folders (m, tmp0o6t8vv6) left by test files their branches never touched. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const { runCampMergeSuite, runSnapshot, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');
const ROOT = path.join(__dirname, '..');
const LEAKY = 'test/leaky.test.cjs';
const OTHER = 'test/other.test.cjs';
const LEAK = { name: 'tmp0o6t8vv6', file: LEAKY };
const leakyTest = (note = '') => `const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
require('node:test')('x', () => fs.mkdirSync(path.join(os.tmpdir(), 'md-left')));${note}\n`;

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

/** A repo whose base holds two leaking test files, and a candidate that changes `changed` on top of it. */
function fixture(t, changed) {
  clearBaselineRuns();
  const repo = path.join(makeTempDir(t, 'md-leak-owner-'), 'repo');
  const commit = (files) => {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    }
    git('-C', repo, 'add', '.');
    git('-C', repo, 'commit', '-qm', 'c');
    return git('-C', repo, 'rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main', repo);
  const base = commit({ [LEAKY]: leakyTest(), [OTHER]: leakyTest(), 'test-support/tmp-cleanup.cjs': fs.readFileSync(path.join(ROOT, 'test-support/tmp-cleanup.cjs'), 'utf8') });
  const candidate = commit({ [changed]: leakyTest(' // changed') });
  return { repo, base, candidate };
}

const run = (leaks = []) => ({ tests: 1, failed: 0, failures: [], leaks });
/** The gate with every suite run faked: the candidate's leaks, its rerun's, and the base's. */
async function judge(plan, { first, again = [], onBase = [] }) {
  const flakes = [];
  const result = await runCampMergeSuite(plan, {
    runSnapshot: async (_repo, head) => run(head === plan.base ? onBase : first),
    rerunFiles: async () => run(again),
    onSuiteFlake: (flake) => flakes.push(flake)
  });
  return { result, flakes };
}

test('a leak from a test file the branch did not touch does not refuse the branch, and goes to the flake filer', async (t) => {
  const { result, flakes } = await judge(fixture(t, 'src/feature.ts'), { first: [LEAK] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(flakes.map((f) => f.file), [LEAKY]);
  assert.match(flakes[0].test, /tmp0o6t8vv6/);
});

test('a leak from a test file the branch changed refuses it and names the file', async (t) => {
  const { result, flakes } = await judge(fixture(t, LEAKY), { first: [LEAK] });
  assert.equal(result.ok, false);
  assert.match(result.reason, /tmp0o6t8vv6 \(test\/leaky\.test\.cjs\)/);
  assert.equal(result.failing.length, 1);
  assert.match(result.failing[0], /tmp0o6t8vv6.*test\/leaky\.test\.cjs/);
  assert.deepEqual(flakes, []);
});

test('a refusal lists only the leaks the branch caused; the others still reach the flake filer', async (t) => {
  const { result, flakes } = await judge(fixture(t, LEAKY), { first: [LEAK, { name: 'm', file: OTHER }] });
  assert.equal(result.ok, false);
  assert.equal(result.failing.length, 1);
  assert.doesNotMatch(result.reason, /other\.test\.cjs/);
  assert.deepEqual(flakes.map((f) => f.file), [OTHER]);
});

test('a leak no test file owns still refuses the branch', async (t) => {
  const { result } = await judge(fixture(t, 'src/feature.ts'), { first: [{ name: 'm' }] });
  assert.equal(result.ok, false);
  assert.match(result.reason, /\bm \(no test file recorded\)/);
});

test('an untouched file that leaks on every candidate run but not on the target is the branch\'s leak', async (t) => {
  const { result } = await judge(fixture(t, 'src/feature.ts'), { first: [LEAK], again: [LEAK] });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.reason, /leaky\.test\.cjs/);
});

test('an untouched file that leaks on the target too is not the branch\'s leak', async (t) => {
  const { result, flakes } = await judge(fixture(t, 'src/feature.ts'), { first: [LEAK], again: [LEAK], onBase: [LEAK] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(flakes.map((f) => f.file), [LEAKY]);
});

/** Folder names from one untouched file: the candidate's run, its rerun and the base's run. */
const named = (...names) => names.map((name) => ({ name, file: LEAKY }));

test('a new leak from an untouched file refuses the branch although the target leaks another folder from that file', async (t) => {
  const { result, flakes } = await judge(fixture(t, 'src/feature.ts'), { first: named('old', 'new-stray'), again: named('old', 'new-stray'), onBase: named('old') });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.deepEqual(result.failing, [`suite temp leak: new-stray (${LEAKY})`]);
  assert.deepEqual(flakes.map((f) => f.test), [`suite temp leak: old (${LEAKY})`]);
});

test('a second folder of a kind the target leaks once is the branch\'s leak', async (t) => {
  const { result } = await judge(fixture(t, 'src/feature.ts'), { first: named('tmp0o6t8vv6', 'tmpeabt6c55'), again: named('tmpaaaa1111', 'tmpbbbb2222'), onBase: named('tmpcccc3333') });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.failing.length, 1);
});

test('a leak the target makes under another random name is not the branch\'s leak', async (t) => {
  for (const [first, again, onBase] of [
    ['tmp0o6t8vv6', 'tmpeabt6c55', 'tmp_x1y2z3w'],
    ['tmp.Ab3dE5gH1j', 'tmp.Zb3dE5gH1k', 'tmp.Qb3dE5gH1l'],
    ['camp-x-Ab3dEf', 'camp-x-Zz9yXw', 'camp-x-Q1w2E3'],
    ['camp-x-41234.d', 'camp-x-51234.d', 'camp-x-1061234.d']
  ]) {
    const { result } = await judge(fixture(t, 'src/feature.ts'), { first: named(first), again: named(again), onBase: named(onBase) });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
});

test('a folder renamed because its name was taken is compared under the name the test gave it', async (t) => {
  const taken = [{ name: 'md-left-4242', made: 'md-left', file: LEAKY }];
  const { result } = await judge(fixture(t, 'src/feature.ts'), { first: taken, again: taken, onBase: named('md-left') });
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('a branch leak whose random name is not recognised still refuses the branch', async (t) => {
  const { result } = await judge(fixture(t, 'src/feature.ts'), { first: named('old', 'straykqz'), again: named('old', 'strayvbn'), onBase: named('old') });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.deepEqual(result.failing, [`suite temp leak: straykqz (${LEAKY})`]);
});

test('a new leak that does not repeat on the rerun is a flake, although the file leaks its old folder again', async (t) => {
  const { result, flakes } = await judge(fixture(t, 'src/feature.ts'), { first: named('old', 'once'), again: named('old'), onBase: named('old') });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(flakes.map((f) => f.test), [`suite temp leak: old (${LEAKY}), suite temp leak: once (${LEAKY})`]);
});

test('an excused leak does not hide a red test', async (t) => {
  const plan = fixture(t, 'src/feature.ts');
  const red = { key: JSON.stringify([OTHER, ['x']]), label: OTHER + ': x', comparable: true, mustPass: false };
  const result = await runCampMergeSuite(plan, {
    runSnapshot: async (_repo, head) => head === plan.base ? run() : { tests: 1, failed: 1, failures: [red], leaks: [LEAK] }
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [red.label]);
});

test('a real suite run names the test file behind each leaked folder, same-named folders included', async (t) => {
  const { repo, candidate } = fixture(t, 'src/feature.ts');
  const { leaks } = await runSnapshot(process.execPath, repo, candidate);
  assert.deepEqual(leaks.map((l) => l.file).sort(), [LEAKY, OTHER]);
  for (const leak of leaks) {
    assert.match(leak.name, /^md-left(-\d+)?$/);
    assert.equal(leak.made ?? leak.name, 'md-left');
  }
});
