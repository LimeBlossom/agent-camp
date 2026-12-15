'use strict';

// Card task-20261210070847-3625: a retry of a close suite queued from inside a running job's onResult carries the
// card id, so a depended-on card's retry runs ahead of older jobs already waiting in the queue.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-retry-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks }));
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: home }, git: () => { throw new Error('no git'); } });
  const order = [];
  const plan = (branch) => ({ repo: home, target: 'lime/local', branch, worktree: home, base: '1', candidate: '2' });
  const queue = (branch, meta, onResult) => hive.queueCampSuite(
    plan(branch), () => true, () => { order.push(branch); if (onResult) onResult(); }, undefined, meta);
  // A retry chains a new link onto the queue, so await until the queue stops growing.
  const drain = async () => { for (let i = 0; i < 10; i++) await hive.campSuiteQueue; };
  return { hive, order, queue, drain };
}

test('a retry queued with its card id runs ahead of older waiting jobs when that card is depended on', async (t) => {
  const f = floor(t, [
    { id: 'a', status: 'doing' }, { id: 'b', status: 'doing' },
    { id: 'dep', status: 'todo', dependsOn: ['b'] }
  ]);
  // The running job's onResult queues the retry of card b while card x's job is already waiting.
  f.queue('w/a', { cardId: 'a' }, () => f.queue('w/b-retry', { cardId: 'b' }));
  f.queue('w/x', { cardId: 'x' });
  await f.drain();
  assert.deepEqual(f.order, ['w/a', 'w/b-retry', 'w/x']);
});

test('a retry queued with no card id and an undepended branch keeps its FIFO place behind waiting jobs', async (t) => {
  const f = floor(t, [
    { id: 'a', status: 'doing' }, { id: 'b', status: 'doing' },
    { id: 'dep', status: 'todo', dependsOn: ['b'] }
  ]);
  f.queue('w/a', { cardId: 'a' }, () => f.queue('w/unknown-retry'));
  f.queue('w/x', { cardId: 'x' });
  await f.drain();
  assert.deepEqual(f.order, ['w/a', 'w/x', 'w/unknown-retry']);
});
