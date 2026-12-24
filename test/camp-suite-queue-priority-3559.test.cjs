'use strict';

// Card task-20261210054329-3559: a done whose card others depend on runs its suite ahead of older queued jobs.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-prio-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks }));
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: home }, git: () => { throw new Error('no git'); } });
  const order = [];
  const queue = (branch, cardId, agentId) => hive.queueCampSuite(
    { repo: home, target: 'lime/local', branch, worktree: home, base: '1', candidate: '2' },
    () => true, () => order.push(branch), undefined, cardId ? { cardId, ...(agentId ? { agentId } : {}) } : undefined);
  const rows = () => logText(hive).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { hive, order, queue, rows };
}

test('a depended-on card runs before older non-depended jobs, oldest first otherwise', async (t) => {
  const f = floor(t, [
    { id: 'a', status: 'doing' }, { id: 'b', status: 'doing' }, { id: 'c', status: 'doing' },
    { id: 'dep', status: 'todo', dependsOn: ['b'] }
  ]);
  f.queue('w/a', 'a');
  f.queue('w/x');
  f.queue('w/b', 'b');
  f.queue('w/c', 'c');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/b', 'w/a', 'w/x', 'w/c']);
});

test('a dependent that is already done does not promote its dependency', async (t) => {
  const f = floor(t, [{ id: 'b', status: 'doing' }, { id: 'dep', status: 'done', dependsOn: ['b'] }]);
  f.queue('w/a', 'a');
  f.queue('w/b', 'b');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/a', 'w/b']);
  await f.hive.appends?.flush?.();
  assert.deepEqual(f.rows().filter((r) => r.kind === 'suite-promoted'), []);
});

test('a promoted job logs suite-promoted with its queue position and the older jobs it ran ahead of', async (t) => {
  const f = floor(t, [
    { id: 'a', status: 'doing' }, { id: 'b', status: 'doing' }, { id: 'c', status: 'doing' },
    { id: 'dep', status: 'todo', dependsOn: ['b'] }
  ]);
  f.queue('w/a', 'a', 'grookey');
  f.queue('w/x');
  f.queue('w/b', 'b', 'chimchar');
  f.queue('w/c', 'c');
  await f.hive.campSuiteQueue;
  await f.hive.appends?.flush?.();
  const promoted = f.rows().filter((r) => r.kind === 'suite-promoted');
  const { ts, ...row } = promoted[0] ?? {};
  assert.equal(promoted.length, 1);
  assert.deepEqual(row, { kind: 'suite-promoted', branch: 'w/b', target: 'lime/local', position: 3, jumped: 2, agentId: 'chimchar', card: 'b' });
  assert.deepEqual(f.order, ['w/b', 'w/a', 'w/x', 'w/c']);
});

// Card 3625: a suite job queued without a card (a done whose routing named none, or a retry) still belongs to the card
// that recorded its branch, so a card other cards wait on runs ahead of older jobs.
test('a job queued with no card id runs ahead when its branch is a depended-on card\'s recorded branch', async (t) => {
  const f = floor(t, [
    { id: 'a', status: 'doing' }, { id: 'b', status: 'doing', resolvedBranch: 'w/b' },
    { id: 'dep', status: 'todo', dependsOn: ['b'] }
  ]);
  f.queue('w/a', 'a');
  f.queue('w/x');
  f.queue('w/b');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/b', 'w/a', 'w/x']);
});

test('a suite job with no card and an unrecorded branch keeps its FIFO place', async (t) => {
  const f = floor(t, [{ id: 'b', status: 'doing' }, { id: 'dep', status: 'todo', dependsOn: ['b'] }]);
  f.queue('w/a', 'a');
  f.queue('w/unknown');
  f.queue('w/b');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/a', 'w/unknown', 'w/b']);
});

test('a branch recorded by two open cards is not attributed to either, so the job keeps its FIFO place', async (t) => {
  const f = floor(t, [
    { id: 'a', status: 'doing' }, { id: 'b', status: 'doing', resolvedBranch: 'w/shared' },
    { id: 'c', status: 'doing', branch: 'w/shared' }, { id: 'dep', status: 'todo', dependsOn: ['b'] }
  ]);
  f.queue('w/a', 'a');
  f.queue('w/shared');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/a', 'w/shared']);
});

test('waiting jobs run in card priority order: next, high, medium, low, oldest first within a level', async (t) => {
  const f = floor(t, [
    { id: 'lo', status: 'doing', priority: 'low' }, { id: 'med', status: 'doing' },
    { id: 'hi', status: 'doing', priority: 'high' }, { id: 'nx', status: 'doing', priority: 'next' },
    { id: 'hi2', status: 'doing', priority: 'high' }
  ]);
  f.queue('w/lo', 'lo');
  f.queue('w/med', 'med');
  f.queue('w/nocard');
  f.queue('w/hi', 'hi');
  f.queue('w/nx', 'nx');
  f.queue('w/hi2', 'hi2');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/nx', 'w/hi', 'w/hi2', 'w/med', 'w/nocard', 'w/lo']);
});

test('a depended-on low card still runs ahead of a next card that nothing waits on', async (t) => {
  const f = floor(t, [
    { id: 'nx', status: 'doing', priority: 'next' }, { id: 'b', status: 'doing', priority: 'low' },
    { id: 'dep', status: 'todo', dependsOn: ['b'] }
  ]);
  f.queue('w/nx', 'nx');
  f.queue('w/b', 'b');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.order, ['w/b', 'w/nx']);
});

test('a low job passed over SUITE_JOB_PASSED_OVER_MAX times runs next, ahead of higher priority jobs', async (t) => {
  const { SUITE_JOB_PASSED_OVER_MAX } = loadTs('src/main/hiveTypes.ts');
  const highs = Array.from({ length: SUITE_JOB_PASSED_OVER_MAX + 2 }, (_, i) => ({ id: `h${i}`, status: 'doing', priority: 'high' }));
  const f = floor(t, [{ id: 'lo', status: 'doing', priority: 'low' }, ...highs]);
  f.queue('w/lo', 'lo');
  for (const h of highs) f.queue(`w/${h.id}`, h.id);
  await f.hive.campSuiteQueue;
  assert.equal(f.order.indexOf('w/lo'), SUITE_JOB_PASSED_OVER_MAX, 'the low job ran right after its last pass');
  await f.hive.appends?.flush?.();
  const starved = f.rows().filter((r) => r.kind === 'suite-starved-head');
  assert.deepEqual(starved.map((r) => [r.branch, r.passedOver]), [['w/lo', SUITE_JOB_PASSED_OVER_MAX]]);
});
