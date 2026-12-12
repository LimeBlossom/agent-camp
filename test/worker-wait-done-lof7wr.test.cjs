'use strict';

// Card lof7wr: a card that goes done drops its worker park.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-08T08:00:00.000Z';
const card = (id, extra = {}) => ({
  id, title: 'T ' + id, status: 'todo', assignee: 'bulba', project: 'PokeCamp', priority: 'high', kind: 'code',
  dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z', merge: false, ...extra
});
const close = (tasks, id) => planTaskMessage({ act: 'task-patch', body: { id, status: 'done', merge: false }, sender: 'god', isBoss: true, tasks, now: NOW, poolWorkers: 3 });

test('closing a parked card clears its workerWait', () => {
  const tasks = [card('a', { workerWait: { kind: 'card', id: 'b' } }), card('b')];
  const plan = close(tasks, 'a');
  assert.equal(plan.ok, true);
  assert.ok('workerWait' in plan.patch);
  assert.equal(plan.patch.workerWait, undefined);
});

test('closing an unparked card adds no workerWait key', () => {
  const plan = close([card('a')], 'a');
  assert.equal(plan.ok, true);
  assert.equal('workerWait' in plan.patch, false);
});
