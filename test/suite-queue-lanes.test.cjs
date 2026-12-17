'use strict';

// A WWR gate job (Unity EditMode, often 15 to 30 minutes) and a Camp suite job merge into different repos, so a slow
// WWR gate must not hold the Camp suite queue: each runs in its own lane, serial within the lane.

const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryHive } = require('../test-support/memory-hive.cjs');

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const fakeGit = (cwd, args) => {
  if (args[0] === 'rev-parse') return { status: 0, stdout: (String(args[args.length - 1]).includes('master') || String(args[args.length - 1]).includes('lime/local') ? BASE : TIP) + '\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
};

const flush = () => new Promise((r) => setImmediate(r));
async function settle(pred) { for (let i = 0; i < 200 && !pred(); i++) await flush(); }

function floor(t, tasks = []) {
  const m = memoryHive({ git: fakeGit });
  m.write(m.root + '/tasks.json', { tasks });
  const hive = m.hive;
  hive.setFfMergeDeps({ repos: { Camp: m.home, GT: m.home }, git: fakeGit });
  const order = [];
  let releaseGt;
  const gtHeld = new Promise((r) => { releaseGt = r; });
  hive.gtSuiteRunner = async (plan) => { order.push('gt:start'); await gtHeld; order.push('gt:end'); return { ok: true, line: 'wwr green' }; };
  hive.campSuiteRunner = async () => { order.push('camp'); return { ok: true, line: 'camp green' }; };
  const done = [];
  const queue = (plan, cardId) => hive.queueCampSuite(plan, () => true, () => done.push(plan.branch), undefined, cardId ? { cardId } : undefined);
  t.after(() => releaseGt());
  return { hive, order, done, queue, releaseGt };
}

const gt = (branch) => ({ repo: '/wwr', kind: 'GT', target: 'master', branch, worktree: '.', base: BASE, candidate: TIP });
const camp = (branch) => ({ repo: '/camp', target: 'lime/local', branch, worktree: '.', base: BASE, candidate: TIP });

test('a Camp suite job runs while a WWR gate job is still running', async (t) => {
  const f = floor(t);
  f.queue(gt('w/gt'));
  f.queue(camp('w/camp'));
  await settle(() => f.done.includes('w/camp'));
  assert.deepEqual(f.done, ['w/camp'], `the Camp job waited behind the WWR gate: ${JSON.stringify(f.order)}`);
  f.releaseGt();
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.done, ['w/camp', 'w/gt']);
});

test('a depended-on WWR gate job is not promoted ahead of Camp jobs, only ahead of other WWR jobs', async (t) => {
  const f = floor(t, [{ id: 'g1', status: 'doing' }, { id: 'g2', status: 'doing' }, { id: 'dep', status: 'todo', dependsOn: ['g2'] }]);
  f.queue(gt('w/g1'), 'g1');
  f.queue(camp('w/c1'));
  f.queue(gt('w/g2'), 'g2');
  f.queue(camp('w/c2'));
  await settle(() => f.done.length >= 2);
  assert.deepEqual(f.done, ['w/c1', 'w/c2'], JSON.stringify(f.order));
  f.releaseGt();
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.done, ['w/c1', 'w/c2', 'w/g2', 'w/g1'], 'the depended-on WWR job still runs first within its lane');
});

test('jobs within the Camp lane still run one at a time', async (t) => {
  const f = floor(t);
  let running = 0;
  let peak = 0;
  f.hive.campSuiteRunner = async () => { running++; peak = Math.max(peak, running); await flush(); running--; return { ok: true, line: 'green' }; };
  f.queue(camp('w/a'));
  f.queue(camp('w/b'));
  f.queue(camp('w/c'));
  await f.hive.campSuiteQueue;
  assert.equal(peak, 1);
  assert.deepEqual(f.done, ['w/a', 'w/b', 'w/c']);
});