'use strict';

// Card task-20261207233017-2335: a Camp suite queued behind a stuck job must not hold the worker's done forever.
// Unit half: the deadline and the queue bound on mock timers and a faked runner. The real done-to-merge pipeline and the
// real process-group kill are in camp-suite-queue-stuck-bound-real.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');

const { raceDeadline } = loadTs('src/main/jobDeadline.ts');

test('raceDeadline settles a hung job with a timed-out error naming the job', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(await raceDeadline(Promise.resolve(7), 1000, 'job'), 7);
  const hung = assert.rejects(raceDeadline(new Promise(() => {}), 100, 'merge review'), /merge review timed out after/);
  t.mock.timers.tick(100);
  await hung;
});

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const fakeGit = (cwd, args) => ({ status: 0, stdout: args[0] === 'rev-parse' ? (String(args[args.length - 1]).includes('lime/local') ? BASE : TIP) + '\n' : '', stderr: '' });

test('a hung Camp suite times out on the job bound, logs the timeout outcome and frees the queue for the next job', async () => {
  const m = memoryHive({ git: fakeGit });
  m.hive.setFfMergeDeps({ repos: { Camp: m.home }, git: fakeGit });
  const rows = [];
  m.hive.appendLog = (row) => { rows.push(row); };
  m.hive.campSuiteJobBoundMs = 1;
  const plan = (branch) => ({ repo: '/camp', target: 'lime/local', branch, worktree: '.', base: BASE, candidate: TIP });
  const results = [];
  m.hive.campSuiteRunner = async (candidate) => (candidate.branch === 'w1/next' ? { ok: true, line: 'green' } : new Promise(() => {}));
  m.hive.queueCampSuite(plan('w1/stuck'), (r) => { results.push(['w1/stuck', r]); return true; }, () => undefined);
  m.hive.queueCampSuite(plan('w1/next'), (r) => { results.push(['w1/next', r]); return true; }, () => undefined);
  await m.hive.campSuiteQueue;
  const finished = rows.filter((r) => r.kind === 'suite-finished');
  assert.ok(finished.some((r) => r.branch === 'w1/stuck' && r.outcome === 'timeout'), JSON.stringify(finished));
  assert.deepEqual(results.map((x) => x[0]), ['w1/stuck', 'w1/next'], 'the next job ran after the stuck one timed out');
});
