'use strict';

// Card camp-patch-unblock-to-pool-one-step: one task-patch can unblock a card and release it to the pool.
// The release is judged on the status the same patch sets, not the status the card had before it.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-06T09:00:00Z';
const PROJECT = 'PokeCamp';
const card = (extra = {}) => ({
  id: 'c1', title: 'c1', status: 'blocked', dependsOn: [], priority: 'medium', createdAt: NOW,
  project: PROJECT, kind: 'code', assignment: 'manual', assignee: 'god', ...extra
});
const release = (tasks, body) => planTaskMessage({
  act: 'task-patch', body: { id: 'c1', ...body }, tasks, sender: 'god', isBoss: true, now: NOW,
  knownAgentIds: new Set(['god', 'ada']), bossId: 'god', headOnBranch: () => 'a'.repeat(40)
});

test('a blocked unstarted card released with status todo and assignment pool lands in the pool in one patch', () => {
  const result = release([card()], { status: 'todo', assignment: 'pool' });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.patch.status, 'todo');
  assert.equal(result.patch.assignment, 'pool');
  assert.equal(result.patch.assignee, '');
});

test('a blocked worker-owned pool card released to the pool in one patch is accepted once the owner is settled', () => {
  const tasks = [card({ assignment: 'pool', assignee: 'ada' })];
  const settled = () => true;
  const result = planTaskMessage({
    act: 'task-patch', body: { id: 'c1', status: 'todo', assignment: 'pool' }, tasks, sender: 'god', isBoss: true,
    now: NOW, knownAgentIds: new Set(['god', 'ada']), bossId: 'god',
    headOnBranch: () => 'a'.repeat(40), poolOwnerSettled: settled
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.patch.assignee, '');
});

test('a doing card is still refused when the same patch sets status todo', () => {
  const result = release([card({ status: 'doing', assignee: 'god' })], { status: 'todo', assignment: 'pool' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /Releasing ownership/);
  assert.match(result.reason, /doing/);
});

test('a blocked card that stays blocked is still refused: the pool needs status todo', () => {
  const result = release([card()], { assignment: 'pool' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /Releasing ownership/);
});

test('a blocked card with a start marker is still refused, even with status todo in the patch', () => {
  const result = release([card({ kind: 'art', startedAt: '2026-12-05T10:00:00Z' })], { status: 'todo', assignment: 'pool' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /started/);
});

// Card task-20261207-pool-busy-blocked-todo: the Boss can release a started todo or blocked pool card.
const startedPool = (status) => card({ kind: 'research', assignment: 'pool', assignee: 'ada', status, startedAt: '2026-12-05T10:00:00Z', claimStartedAt: '2026-12-05T10:00:00Z' });
const asBoss = (tasks, isBoss) => planTaskMessage({
  act: 'task-patch', body: { id: 'c1', assignment: 'pool' }, tasks, sender: isBoss ? 'god' : 'ada', isBoss, now: NOW,
  knownAgentIds: new Set(['god', 'ada']), bossId: 'god', headOnBranch: () => 'a'.repeat(40), poolOwnerSettled: () => 'ada still has a session'
});

test('the Boss releases a started todo pool card back to the pool', () => {
  const result = asBoss([startedPool('todo')], true);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.patch.assignee, '');
});

test('the Boss releases a started blocked pool card back to the pool with status todo', () => {
  const result = planTaskMessage({
    act: 'task-patch', body: { id: 'c1', assignment: 'pool', status: 'todo' }, tasks: [startedPool('blocked')], sender: 'god', isBoss: true,
    now: NOW, knownAgentIds: new Set(['god', 'ada']), bossId: 'god', headOnBranch: () => 'a'.repeat(40)
  });
  assert.equal(result.ok, true, result.reason);
});

test('the Boss still cannot release a doing pool card', () => {
  const result = asBoss([startedPool('doing')], true);
  assert.equal(result.ok, false);
  assert.match(result.reason, /doing/);
});

test('a worker still cannot release a started todo pool card', () => {
  const result = asBoss([startedPool('todo')], false);
  assert.equal(result.ok, false);
});
