'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { dormantWakeReason } = loadTs('src/shared/dormantWake.ts');
const { noProgressPendingWork } = loadTs('src/main/quotaWatch.ts');

const GOD = 'god';
const SHELVED = '2026-12-06T21:10:53.000Z';

function godCard(extra = {}) {
  return { id: 'backlog-20261206210053-e2q8', title: 'shelved', status: 'todo', assignee: GOD, dependsOn: [], backloggedAt: SHELVED, ...extra };
}

test('a backlogged todo card assigned to god is not pending work for god', () => {
  const tasks = [godCard()];
  assert.equal(dormantWakeReason(GOD, tasks, []), null, 'no wake');
  assert.equal(noProgressPendingWork(GOD, tasks, []), null, 'no no-progress notice');
});

test('a backlogged doing card is not pending work either', () => {
  const tasks = [godCard({ status: 'doing' })];
  assert.equal(dormantWakeReason(GOD, tasks, []), null);
  assert.equal(noProgressPendingWork(GOD, tasks, []), null);
});

test('a backlogged card does not hide an unshelved card on the same agent', () => {
  const live = { id: 'live-1', title: 'live', status: 'todo', assignee: GOD, dependsOn: [] };
  const tasks = [godCard(), live];
  assert.deepEqual(dormantWakeReason(GOD, tasks, []), { taskIds: ['live-1'], messageIds: [] });
  assert.deepEqual(noProgressPendingWork(GOD, tasks, []), { taskIds: ['live-1'], messageIds: [] });
});

test('once backloggedAt is cleared the card counts as pending again (wake and no-progress)', () => {
  const unshelved = godCard({ backloggedAt: undefined });
  const tasks = [unshelved];
  assert.deepEqual(dormantWakeReason(GOD, tasks, []), { taskIds: ['backlog-20261206210053-e2q8'], messageIds: [] });
  assert.deepEqual(noProgressPendingWork(GOD, tasks, []), { taskIds: ['backlog-20261206210053-e2q8'], messageIds: [] });
});

test('a done card with a stale backloggedAt is still not pending (unchanged)', () => {
  const tasks = [godCard({ status: 'done' })];
  assert.equal(dormantWakeReason(GOD, tasks, []), null);
});
