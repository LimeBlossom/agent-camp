'use strict';

// Card 693: a whole-file timeout under load says nothing about the branch, so it must not decline it. The gate compares
// the file on the target and on the branch again before it blames the branch; else the done is held as "could not verify".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runCampMergeSuite, clearBaselineRuns, parseRun, suiteTestArgs } = loadTs('src/main/campMergeSuite.ts');

// Rows of the 17:06 decline on 2026-12-23: file-level reds, message as node reported it.
const TIMED_OUT = 'test timed out after 120000ms';
const A = 'test/approved-merge-a.test.cjs';
const B = 'test/unity-shared-library.test.cjs';
const timeout = (file) => ({ key: JSON.stringify([file, [file]]), label: `${file}: ${file}`, comparable: false, fileLevel: true, timeout: true, mustPass: false, message: TIMED_OUT });
const assertion = (file, name) => ({ key: JSON.stringify([file, [name]]), label: `${file}: ${name}`, comparable: true, mustPass: false, message: 'expected 1' });
/** A runMcpSession that ran out of file time: a timeout under the same key as that test's assertion red. */
const sessionTimeout = (file, name) => ({ ...assertion(file, name), timeout: true, message: 'MCP server hung until the test file deadline: no reply to id 1' });
const run = (failures, extra = {}) => ({ tests: 5, failed: failures.length, failures, ...extra });

/** `cand` and `base` list the runs of each head in order; `reruns` the rerun of the red files. An Error is thrown. */
async function gate({ cand, reruns = [], base = [] }) {
  clearBaselineRuns();
  const calls = [];
  const flakes = [];
  const next = (list, who, files) => {
    calls.push(files ? [who, ...files] : [who]);
    assert.ok(list.length, `unexpected ${who} run`);
    const r = list.shift();
    if (r instanceof Error) throw r;
    return r;
  };
  const result = await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async (repo, head, signal, files) => next(head === 'base' ? base : cand, head, files),
    rerunFiles: async (repo, head, files) => next(reruns, 'rerun', files),
    onSuiteFlake: (f) => flakes.push(f.file)
  });
  return { result, calls, flakes };
}
const redRow = (result, file) => (result.reds ?? []).find((r) => r.file === file);

test('parseRun marks a whole-file timeout, and keeps a real assertion failure of the same file apart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-timeout-693-'));
  try {
    fs.writeFileSync(path.join(dir, 'hang.test.cjs'), "const test = require('node:test');\ntest('bad', () => { throw new Error('real'); });\ntest('never', () => new Promise(() => { setInterval(() => {}, 1000); }));\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, suiteTestArgs(['hang.test.cjs'], 3000), { cwd: dir, env, encoding: 'utf8' });
    const { failures } = parseRun(dir, r.stdout, r.status);
    const file = failures.find((f) => f.fileLevel);
    assert.equal(file?.timeout, true);
    const bad = failures.find((f) => /bad/.test(f.label));
    assert.ok(bad, 'the assertion failure is reported beside the timeout');
    assert.ok(!bad.timeout);
    assert.equal(bad.comparable, true);
  } finally { rmTree(dir); }
});

test('whole-file timeouts that are green on the rerun pass, and the result says so for each file', async () => {
  const { result, calls, flakes } = await gate({ cand: [run([timeout(A), timeout(B)])], reruns: [run([])] });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [['cand'], ['rerun', A, B]]);
  assert.deepEqual(flakes, [A, B]);
  for (const f of [A, B]) assert.deepEqual(redRow(result, f), { file: f, timeout: true, rerun: 'green' });
});

test('the flake report of a whole-file timeout says it was one, and an assertion flake does not', async () => {
  const seen = [];
  const red = assertion(B, 'adds up');
  const lists = { cand: [run([timeout(A), red])], reruns: [{ ...run([]), passed: [red.key] }] };
  await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async () => lists.cand.shift(),
    rerunFiles: async () => lists.reruns.shift(),
    onSuiteFlake: (f) => seen.push([f.file, f.timeout === true])
  });
  assert.deepEqual(seen, [[A, true], [B, false]]);
});

test('a timeout flake carries the load of the run that timed out, not the rerun', async () => {
  const seen = [];
  const load = { load1: 175, cpus: 32 };
  await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, {
    runSnapshot: async () => run([{ ...timeout(A), load }]),
    rerunFiles: async () => run([]),
    onSuiteFlake: (f) => seen.push(f.load)
  });
  assert.deepEqual(seen, [load]);
});

test('the gate reporter reads the load when a file times out', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-timeout-load-'));
  t.after(() => rmTree(dir));
  fs.writeFileSync(path.join(dir, 'hang.test.cjs'), "require('node:test')('hangs', () => new Promise(() => { setInterval(() => {}, 1000); }));\n");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, suiteTestArgs(['hang.test.cjs'], 500), { cwd: dir, env, encoding: 'utf8' });
  const [failure] = parseRun(dir, child.stdout, child.status).failures.filter((f) => f.timeout);
  assert.ok(failure, child.stdout + child.stderr);
  assert.equal(failure.load.cpus, os.cpus().length);
  assert.equal(typeof failure.load.load1, 'number');
});

test('timeouts on both runs with the target timing out too: could not verify, nothing is named against the branch', async () => {
  const { result, calls } = await gate({ cand: [run([timeout(A), timeout(B)])], reruns: [run([timeout(A), timeout(B)])], base: [run([timeout(A), timeout(B)])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [], 'an empty failing list is what holds the done instead of declining it');
  assert.equal(result.unverified, true);
  assert.match(result.reason, /could not verify/);
  assert.deepEqual(calls, [['cand'], ['rerun', A, B], ['base', A, B]], 'the target decides, so the branch is not run a third time');
  assert.deepEqual(redRow(result, A), { file: A, timeout: true, rerun: 'timeout', target: 'timeout' });
});

test('a hang the branch caused is declined: the target is green between two branch runs that time out', async () => {
  const { result, calls } = await gate({ cand: [run([timeout(A)]), run([timeout(A)])], reruns: [run([timeout(A)])], base: [run([])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [timeout(A).label]);
  assert.ok(!result.unverified);
  assert.deepEqual(calls, [['cand'], ['rerun', A], ['base', A], ['cand', A]]);
  assert.deepEqual(redRow(result, A), { file: A, timeout: true, rerun: 'timeout', target: 'green', confirm: 'timeout' });
});

test('a branch that is green right after the target was: the timeouts were the machine, so it passes', async () => {
  const { result } = await gate({ cand: [run([timeout(A)]), run([])], reruns: [run([timeout(A)])], base: [run([])] });
  assert.equal(result.ok, true, result.reason);
  assert.equal(redRow(result, A).confirm, 'green');
});

test('a hang in one file is declined while a file the target cannot finish either is not blamed', async () => {
  const { result, calls } = await gate({ cand: [run([timeout(A), timeout(B)]), run([timeout(A)])], reruns: [run([timeout(A), timeout(B)])], base: [run([timeout(B)])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [timeout(A).label]);
  assert.deepEqual(calls[3], ['cand', A], 'only the file the target finished runs again');
});

// A file can fail an assertion and then hang: node reports both. The hang is judged as if the assertion were not there.
test('a rerun that fails an assertion the target has too and still hangs does not lose the hang', async () => {
  const old = assertion(A, 'old red');
  const { result, calls } = await gate({ cand: [run([timeout(A)]), run([timeout(A)])], reruns: [run([timeout(A), old])], base: [run([old])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [timeout(A).label]);
  assert.deepEqual(calls, [['cand'], ['rerun', A], ['base', A], ['cand', A]]);
  assert.deepEqual(redRow(result, A), { file: A, timeout: true, rerun: 'timeout', target: 'red', confirm: 'timeout' });
});

test('a rerun that hangs beside an assertion the target does not have declines on the assertion', async () => {
  const real = assertion(A, 'adds up');
  const { result } = await gate({ cand: [run([timeout(A)])], reruns: [run([timeout(A), real])], base: [run([])] });
  assert.equal(result.ok, false);
  assert.ok(result.failing.includes(real.label), JSON.stringify(result.failing));
  assert.ok(!result.unverified);
});

test('a confirming run that hangs beside an assertion the target has too is still a hang', async () => {
  const old = assertion(A, 'old red');
  const { result } = await gate({ cand: [run([timeout(A)]), run([timeout(A), old])], reruns: [run([timeout(A)])], base: [run([old])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [timeout(A).label]);
  assert.equal(redRow(result, A).confirm, 'timeout');
});

test('a confirming run that hangs beside a new assertion names both', async () => {
  const real = assertion(A, 'adds up');
  const { result } = await gate({ cand: [run([timeout(A)]), run([timeout(A), real])], reruns: [run([timeout(A)])], base: [run([])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [timeout(A).label, real.label]);
});

test('a target that fails an assertion and hangs did not finish the file: held, the branch is not blamed', async () => {
  const old = assertion(A, 'old red');
  for (const first of [[timeout(A)], [timeout(A), old]]) {
    const { result, calls } = await gate({ cand: [run(first)], reruns: [run(first)], base: [run([timeout(A), old])] });
    assert.equal(result.ok, false);
    assert.deepEqual(result.failing, []);
    assert.equal(result.unverified, true);
    assert.deepEqual(calls, [['cand'], ['rerun', A], ['base', A]]);
    assert.equal(redRow(result, A).target, 'timeout');
  }
});

test('a file the target does not have cannot be excused by it: a hang in a new test file is the branch\'s', async () => {
  const { result } = await gate({ cand: [run([timeout(A)]), run([timeout(A)])], reruns: [run([timeout(A)])], base: [{ tests: 0, failed: 0, failures: [], absent: [A] }] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [timeout(A).label]);
  assert.equal(redRow(result, A).target, 'absent');
});

test('a rerun that throws leaves timeouts unverified, and the result carries its error', async () => {
  const { result } = await gate({ cand: [run([timeout(A)])], reruns: [new Error('the test runner did not report a complete suite: it hit the 900 s limit')], base: [run([timeout(A)])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, []);
  assert.equal(result.unverified, true);
  const row = redRow(result, A);
  assert.equal(row.timeout, true);
  assert.equal(row.rerun, 'error');
  assert.match(row.rerunError, /900 s limit/);
});

test('a rerun with a failure it cannot pin to its files excuses nothing, and the result says why', async () => {
  const { result } = await gate({ cand: [run([timeout(A)])], reruns: [{ tests: 5, failed: 1, failures: [] }], base: [run([timeout(A)])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, []);
  assert.equal(redRow(result, A).rerun, 'untrusted');
});

test('a real assertion failure beside timeouts still declines, and names only the assertion', async () => {
  const real = assertion(B, 'adds up');
  const { result } = await gate({ cand: [run([timeout(A), real])], reruns: [run([timeout(A), real])], base: [run([timeout(A)])] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, [real.label]);
  assert.equal(redRow(result, B).timeout, false);
  assert.equal(redRow(result, B).rerun, 'red');
});

test('a must-pass file that times out is held, and is neither rerun nor excused', async () => {
  const must = { ...timeout('test/camp-mcp-server-load.test.cjs'), mustPass: true };
  const { result, calls } = await gate({ cand: [run([must])] });
  assert.equal(result.ok, false);
  assert.equal(result.unverified, true);
  assert.deepEqual(calls, [['cand']]);
});

test('an assertion that fails once the timed-out file gets to run is a real failure, not a timeout', async () => {
  const real = assertion(A, 'adds up');
  const { result } = await gate({ cand: [run([timeout(A)]), run([real])], reruns: [run([real])], base: [run([])] });
  assert.equal(result.ok, false);
  assert.ok(result.failing.includes(real.label), JSON.stringify(result.failing));
  assert.ok(!result.unverified);
});

test('a temp leak declines before the timeouts are judged, and its row still names the timed-out files', async () => {
  const { result, calls } = await gate({ cand: [run([timeout(A)], { leaks: [{ name: 'left-behind' }] })] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failing, ['suite temp leak: left-behind (no test file recorded)']);
  assert.deepEqual(calls, [['cand']]);
  assert.deepEqual(result.reds, [{ file: A, timeout: true, rerun: 'not-run' }]);
});

for (const [rerunIs, others] of [['finishes red', []], ['times out again', [timeout(A)]]]) {
  test(`a session timeout does not hide the same test's assertion red on a rerun that ${rerunIs}`, async () => {
    const real = assertion(A, 'adds up');
    const { result } = await gate({ cand: [run([sessionTimeout(A, 'adds up')])], reruns: [run([real, ...others])], base: [run([])] });
    assert.equal(result.ok, false, result.line);
    assert.ok(result.failing.includes(real.label), JSON.stringify(result.failing));
    assert.ok(!result.unverified);
  });
}
