'use strict';

// Card task-20261211014931-3987: a GT suite job in Camp's gate queue runs the WWR gate runner (Core fast, compile,
// EditMode through the Unity broker), never the Camp node suite, under its own longer bound.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { memoryHiveStore } = loadTs('src/main/hiveSeams.ts');

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
/** Enough git for prepareQueuedCampSuite: refs resolve, the tip fast-forwards onto the base. */
const fakeGit = (cwd, args) => {
  if (args[0] === 'rev-parse') return { status: 0, stdout: (String(args[args.length - 1]).includes('master') || String(args[args.length - 1]).includes('lime/local') ? BASE : TIP) + '\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
};

function floor() {
  const home = '/fake/home';
  const hive = new HiveManager(() => home);
  hive.setStore(memoryHiveStore({ [home + '/hive/tasks.json']: JSON.stringify({ tasks: [] }) }));
  hive.setFfMergeDeps({ repos: { Camp: home, GT: home }, git: fakeGit });
  const calls = { camp: [], gt: [] };
  hive.campSuiteRunner = async (plan) => { calls.camp.push(plan); return { ok: true, line: 'camp green' }; };
  hive.gtSuiteRunner = async (plan) => { calls.gt.push(plan); return { ok: true, line: 'wwr green' }; };
  const results = [];
  const queue = (plan) => hive.queueCampSuite(plan, () => true, (e) => results.push(e));
  return { hive, calls, results, queue };
}

test('a GT plan runs the WWR gate runner, not the Camp suite', async () => {
  const f = floor();
  f.queue({ repo: '/wwr', kind: 'GT', target: 'master', branch: 'w/gt', worktree: '.', base: BASE, candidate: TIP });
  await f.hive.campSuiteQueue;
  assert.equal(f.calls.camp.length, 0, 'the Camp node suite must not run for WWR');
  assert.equal(f.calls.gt.length, 1, JSON.stringify(f.results));
  assert.equal(f.results[0].result?.line, 'wwr green', JSON.stringify(f.results));
});

test('a Camp plan still runs the Camp suite runner', async () => {
  const f = floor();
  f.queue({ repo: '/camp', target: 'lime/local', branch: 'w/camp', worktree: '.', base: BASE, candidate: TIP });
  await f.hive.campSuiteQueue;
  assert.equal(f.calls.camp.length, 1, JSON.stringify(f.results));
  assert.equal(f.calls.gt.length, 0);
});

test('a GT job is bounded by its own deadline, longer than the Camp suite bound', async () => {
  const f = floor();
  assert.ok(f.hive.gtSuiteJobBoundMs > f.hive.campSuiteJobBoundMs, 'a Core + EditMode run outlasts the Camp suite');
  f.hive.campSuiteJobBoundMs = 2;
  f.hive.gtSuiteJobBoundMs = 5000;
  f.hive.gtSuiteRunner = async () => { const t0 = Date.now();
    while (Date.now() - t0 < 10) await new Promise((r) => setImmediate(r)); return { ok: true, line: 'slow wwr green' }; };
  f.queue({ repo: '/wwr', kind: 'GT', target: 'master', branch: 'w/gt', worktree: '.', base: BASE, candidate: TIP });
  await f.hive.campSuiteQueue;
  assert.equal(f.results[0].result?.line, 'slow wwr green', JSON.stringify(f.results));
});

test('a WWR gate that never ends is abandoned at its bound and told to stop', async () => {
  const f = floor();
  f.hive.gtSuiteJobBoundMs = 40;
  let signal;
  f.hive.gtSuiteRunner = (plan, options) => { signal = options?.signal; return new Promise(() => {}); };
  const outcome = await f.hive.runGtGate({ repo: '/wwr', base: BASE, candidate: TIP }, 'main').then(() => 'resolved', (e) => e.message);
  assert.match(outcome, /WWR gate timed out/);
  assert.equal(signal?.aborted, true, 'the runner is aborted, so its broker request is withdrawn or cancelled');
});
