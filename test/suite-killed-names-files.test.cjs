'use strict';

require('../test-support/fixture-identity.cjs');

// A suite killed at its outer limit (LitRPGEngine, 2026-12-31: five 15 and 30 minute kills, no file ever named) must say which test files were still running.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const { runCampMergeSuite, runSnapshot, suiteRunLimitMs, clearBaselineRuns, SUITE_TEST_TIMEOUT_MS, SUITE_JOB_MARGIN_MS } = loadTs('src/main/campMergeSuite.ts');
const { laneSuiteRun } = loadTs('src/main/suiteLaneRuns.ts');
const { CAMP_SUITE_JOB_BOUND_MS } = loadTs('src/main/hiveTypes.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

function fixture(t, files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-killed-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', 'main', repo);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  }
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'base');
  return { tmp, repo, head: git('-C', repo, 'rev-parse', 'HEAD') };
}

const gate = (f, node, options) => {
  clearBaselineRuns();
  return runCampMergeSuite({ repo: f.repo, candidate: f.head, base: f.head }, {
    signal: options?.signal,
    jobDeadlineMs: options?.jobDeadlineMs,
    runSnapshot: (repo, head, signal, files) => runSnapshot(node, repo, head, options, signal, files)
  });
};

function writeFakeRunner(tmp, readyFile) {
  const fake = path.join(tmp, 'fake-node');
  const line = (type, file) => `printf '{"type":"${type}","file":"%s/test/${file}.test.cjs"}\\n' "$d"`;
  const lines = [
    '#!/bin/sh',
    'd=$(pwd -P)',
    line('test-file', 'queued'),
    line('file-begin', 'done'),
    line('file-begin', 'hung'),
    line('file-time', 'done'),
    `printf '{"type":"file-be'`,
    ...(readyFile ? [`printf 'ready' > ${JSON.stringify(readyFile)}`] : []),
    'exec sleep 30',
    ''
  ];
  fs.writeFileSync(fake, lines.join('\n'), { mode: 0o755 });
  return fake;
}

test('a runner killed at the default run limit names the files it had begun and not ended', async (t) => {
  const f = fixture(t, { 'base.txt': 'base\n' });
  const fake = writeFakeRunner(f.tmp);
  // Goes through suiteRunLimitMs with an injected job deadline and viable file limit (1 s < 3 s budget); reverting runSuite to DEFAULT_TEST_TIMEOUT_SEC hits the abort instead.
  const result = await gate(f, fake, {
    suite: { tests: ['test/*.test.cjs'], timeoutSec: 1 },
    jobDeadlineMs: Date.now() + SUITE_JOB_MARGIN_MS + 3000,
    signal: AbortSignal.timeout(15_000)
  });
  assert.equal(result.ok, false);
  assert.match(result.reason.split('\n')[0], /still running when it was killed: test\/hung\.test\.cjs$/);
  assert.deepEqual(result.reds, [{ file: 'test/hung.test.cjs', timeout: true, rerun: 'not-run' }]);
  assert.deepEqual(result.killed, ['test/hung.test.cjs']);
});

test('insufficient job budget is reported distinctly before spawning the runner', async (t) => {
  const f = fixture(t, { 'base.txt': 'base\n' });
  const marker = path.join(f.tmp, 'spawned');
  const fake = writeFakeRunner(f.tmp, marker);
  const result = await gate(f, fake, {
    suite: { tests: ['test/*.test.cjs'], timeoutSec: 600 },
    jobDeadlineMs: Date.now() + 60_000
  });
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(marker), false, 'runner must not be spawned without a viable budget');
  assert.match(result.reason, /gate job budget exhausted before starting the suite/);
  assert.equal(result.reds, undefined);
  assert.equal(result.killed, undefined);
});

test('a job deadline kill through laneSuiteRun preserves unfinished files and timeout reds', async (t) => {
  const f = fixture(t, { 'base.txt': 'base\n' });
  const fake = writeFakeRunner(f.tmp);
  const hive = { campSuiteJobBoundMs: 4000, suiteLaneRuns: new Set(), gateDrainWait: null };
  // Omit jobDeadlineMs on gate so runSuite uses its default limit and laneSuiteRun's deadline is what kills the active runner.
  const result = await laneSuiteRun(hive, 'camp', { repo: f.repo, candidate: f.head }, (abort) => gate(f, fake, { signal: abort.signal }));
  assert.equal(result.ok, false);
  assert.match(result.reason.split('\n')[0], /timed out after .*still running when it was killed: test\/hung\.test\.cjs$/);
  assert.deepEqual(result.reds, [{ file: 'test/hung.test.cjs', timeout: true, rerun: 'not-run' }]);
  assert.deepEqual(result.killed, ['test/hung.test.cjs']);
});

test('deliberate cancellation stays distinct from a deadline kill even after file-begin output', async (t) => {
  const f = fixture(t, { 'base.txt': 'base\n' });
  const ready = path.join(f.tmp, 'ready');
  const fake = writeFakeRunner(f.tmp, ready);
  const controller = new AbortController();
  const pending = gate(f, fake, { signal: controller.signal });
  await until(() => fs.existsSync(ready));
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.reason, /the suite run was aborted$/);
  assert.doesNotMatch(result.reason, /hung\.test\.cjs/);
  assert.equal(result.reds, undefined);
  assert.equal(result.killed, undefined);
});

test('the real reporter marks only the running file, and a signal kill is not counted as the limit', async (t) => {
  // b kills the runner above it while it runs: a has ended, c waits for the one slot.
  const quick = "require('node:test')('ok', () => {});\n";
  const f = fixture(t, {
    'test/a.test.cjs': quick, 'test/c.test.cjs': quick,
    'test/b.test.cjs': "require('node:test')('kill', () => { process.kill(process.ppid, 'SIGKILL'); });\n"
  });
  const result = await gate(f, process.execPath, { suite: { tests: ['test/*.test.cjs'], concurrency: 1 } });
  assert.match(result.reason, /still running when it was killed: test\/b\.test\.cjs$/);
  assert.equal(result.killed, undefined);
});

test("the run limit passes each file's limit for every configurable suite, and caps to time left in the job bound", () => {
  // 900 s is the most a project's timeoutSec may be.
  for (const fileMs of [SUITE_TEST_TIMEOUT_MS, 600_000, 900_000]) {
    assert.ok(suiteRunLimitMs(fileMs) > fileMs, String(fileMs));
    assert.ok(suiteRunLimitMs(fileMs) < CAMP_SUITE_JOB_BOUND_MS, String(fileMs));
  }
  // After 6 min of setup, lock wait and typecheck, a 600 s suite's 25 min limit shrinks to 22 min so it fires before the 30 min bound.
  const remaining = CAMP_SUITE_JOB_BOUND_MS - 6 * 60_000;
  assert.equal(suiteRunLimitMs(600_000, remaining), remaining - SUITE_JOB_MARGIN_MS);
  // Insufficient remaining budget (below fileLimitMs + teardown margin) returns null rather than a sub-file-limit floor.
  assert.equal(suiteRunLimitMs(600_000, 60_000), null);
  assert.equal(suiteRunLimitMs(600_000, SUITE_JOB_MARGIN_MS + 600_000), null);
  assert.equal(suiteRunLimitMs(600_000, SUITE_JOB_MARGIN_MS + 600_001), 600_001);
});

test('laneSuiteRun passes the job deadline to the suite runner', async () => {
  const hive = { campSuiteJobBoundMs: 123_456, suiteLaneRuns: new Set(), gateDrainWait: null };
  const before = Date.now();
  const seen = await laneSuiteRun(hive, 'camp', { repo: '/r', candidate: 'c' }, async (_abort, deadlineMs) => deadlineMs);
  const after = Date.now();
  assert.ok(seen >= before + 123_456 && seen <= after + 123_456, `deadline ${seen} outside [${before + 123_456}, ${after + 123_456}]`);
});
