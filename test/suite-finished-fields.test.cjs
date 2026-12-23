'use strict';

// suite-finished names the tree the lane tested and the slowest test files of that run.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore } = loadTs('src/main/hiveSeams.ts');
const { REPORTER, parseRun, runCampMergeSuite } = loadTs('src/main/campMergeSuite.ts');

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const TREE = 'd'.repeat(40);
const fakeGit = (cwd, args) => {
  const last = String(args[args.length - 1]);
  if (args[0] === 'rev-parse') return { status: 0, stdout: (last.endsWith('^{tree}') ? TREE : /master|lime\/local/.test(last) ? BASE : TIP) + '\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
};
const TIMES = Array.from({ length: 25 }, (_, i) => [`test/f${i}.test.cjs`, i * 100 + 0.4]);
const PLANS = {
  gt: { repo: '/wwr', kind: 'GT', target: 'master', branch: 'w/gt', worktree: '.', base: BASE, candidate: TIP },
  camp: { repo: '/camp', target: 'lime/local', branch: 'w/camp', worktree: '.', base: BASE, candidate: TIP }
};

async function finishedRow(lane) {
  const home = '/fake/home';
  const hive = new HiveManager(() => home);
  hive.setStore(memoryHiveStore({ [home + '/hive/tasks.json']: JSON.stringify({ tasks: [] }) }));
  hive.setFfMergeDeps({ repos: { Camp: home, GT: home }, git: fakeGit });
  const logs = [];
  const append = hive.appendLog.bind(hive);
  hive.appendLog = (row) => { logs.push(row); return append(row); };
  hive.campSuiteRunner = async (plan, options) => {
    options.onRun?.({ candidate: plan.candidate, fileTimes: TIMES });
    return { ok: true, line: 'green' };
  };
  hive.gtSuiteRunner = async () => ({ ok: true, line: 'green' });
  hive.queueCampSuite(PLANS[lane], () => true, () => {});
  await (lane === 'gt' ? hive.gtSuiteLane : hive.campSuiteQueue);
  return logs.find((row) => row.kind === 'suite-finished');
}

test('the Camp suite-finished row names the tested tree and its slowest files', async () => {
  const row = await finishedRow('camp');
  assert.equal(row.testedTree, TREE);
  assert.equal(row.slowestFiles.length, 20);
  assert.deepEqual(row.slowestFiles[0], ['test/f24.test.cjs', 2400]);
  assert.deepEqual(row.slowestFiles[19], ['test/f5.test.cjs', 500]);
  assert.equal(row.outcome, 'ran');
  assert.equal(row.suiteRuns, 1);
});

test('the WWR suite-finished row names the tested tree', async () => {
  const row = await finishedRow('gt');
  assert.equal(row.testedTree, TREE);
  assert.equal(row.slowestFiles, undefined);
});

test('the suite reporter times each test file, and only files', async () => {
  const { default: report } = await import(REPORTER);
  const file = '/snap/test/a.test.cjs';
  const complete = (name, nesting, ms) => ({ type: 'test:complete', data: { name, nesting, file, details: { duration_ms: ms } } });
  const events = [complete('one test', 0, 5), complete('nested', 1, 6), complete('test/a.test.cjs', 0, 40), { type: 'test:summary', data: { counts: { tests: 1, failed: 0 } } }];
  let out = '';
  for await (const chunk of report((async function* () { yield* events; })())) out += chunk;
  const run = parseRun('/snap', out, 0);
  assert.deepEqual(run.fileTimes, [['test/a.test.cjs', 40]]);
  assert.equal(run.tests, 1);
});

test('runCampMergeSuite hands over the candidate run\'s file times', async () => {
  const seen = [];
  const result = await runCampMergeSuite({ repo: '/camp', base: BASE, candidate: TIP }, {
    runSnapshot: async () => ({ tests: 1, failed: 0, failures: [], fileTimes: TIMES.slice(0, 2) }),
    onRun: (info) => seen.push(info)
  });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [{ candidate: TIP, fileTimes: TIMES.slice(0, 2) }]);
});
