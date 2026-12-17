'use strict';

// Card task-20261209005239-lo7y0x: a declined suite red keeps node's assertion message so a flake is diagnosable from the log.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');

const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');

test('a regression result carries the assertion message beside the label', async () => {
  clearBaselineRuns();
  const failure = { key: JSON.stringify(['test/a.test.cjs', ['case']]), label: 'test/a.test.cjs: case', comparable: true, mustPass: false, message: 'expected blocked, got idle' };
  const runSnapshot = async (_repo, head) => head === 'cand' ? { tests: 2, failed: 1, failures: [failure] } : { tests: 2, failed: 0, failures: [] };
  const result = await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, { runSnapshot });
  assert.equal(result.ok, false);
  assert.deepEqual(result.messages, [{ label: 'test/a.test.cjs: case', message: 'expected blocked, got idle' }]);
});

test('a failure with no message adds no empty entry', async () => {
  clearBaselineRuns();
  const failure = { key: JSON.stringify(['test/x.test.cjs', ['x']]), label: 'x', comparable: true, mustPass: false };
  const runSnapshot = async (_repo, head) => head === 'cand' ? { tests: 1, failed: 1, failures: [failure] } : { tests: 1, failed: 0, failures: [] };
  const result = await runCampMergeSuite({ repo: '/r', candidate: 'cand', base: 'base' }, { runSnapshot });
  assert.deepEqual(result.messages, []);
});

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const fakeGit = (cwd, args) => ({ status: 0, stdout: args[0] === 'rev-parse' ? (String(args[args.length - 1]).includes('lime/local') ? BASE : TIP) + '\n' : '', stderr: '' });

// The gate declining a red lands in the same queueCampSuite completion that logs the row, so the queue is driven directly with the runner faked
// and appendLog captured (its real sink is an async disk writer).
function suiteFloor() {
  const m = memoryHive({ git: fakeGit });
  m.hive.setFfMergeDeps({ repos: { Camp: m.home }, git: fakeGit });
  const plan = { repo: '/camp', target: 'lime/local', branch: 'w1/feature', worktree: '.', base: BASE, candidate: TIP };
  const rows = [];
  m.hive.appendLog = (row) => { rows.push(row); };
  const run = async (runner) => {
    m.hive.campSuiteRunner = runner;
    m.hive.queueCampSuite(plan, () => true, () => undefined);
    await m.hive.campSuiteQueue;
    return rows.find((r) => r.kind === 'suite-finished');
  };
  return { run };
}

test('the suite-finished log row carries the red messages when the gate declines a red', async () => {
  const f = suiteFloor();
  const messages = [{ label: 'test/a.test.cjs: case', message: 'expected blocked, got idle' }];
  const row = await f.run(async () => ({ ok: false, reason: 'Full Camp suite found regressions', failing: ['test/a.test.cjs: case'], messages }));
  assert.ok(row, 'a suite-finished row was logged');
  assert.equal(row.outcome, 'ran');
  assert.deepEqual(row.red, messages);
});

test('a green suite logs no red field', async () => {
  const f = suiteFloor();
  const row = await f.run(async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' }));
  assert.ok(row);
  assert.equal('red' in row, false);
});
