'use strict';

// Card lowppc: cards that wait on each other can never finish, so the park that would close the loop is refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { cardColumn } = loadTs('src/shared/waitingOn.ts');

const NOW = '2026-12-08T08:00:00.000Z';
const W = 'bulba';
const card = (id, extra = {}) => ({
  id, title: 'T ' + id, status: 'todo', assignee: W, project: 'PokeCamp', priority: 'high', kind: 'code',
  dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z', ...extra
});
const park = (tasks, id, on) => planTaskMessage({ act: 'task-patch', body: { id, waitingOn: { kind: 'card', id: on } }, sender: W, isBoss: false, tasks, now: NOW });
const applied = (tasks, plan) => tasks.map((t) => t.id !== plan.id ? t : { ...t, ...plan.patch });

test('a waits b, then b waits a: the second park is refused and names the loop', () => {
  const first = park([card('a'), card('b')], 'a', 'b');
  assert.equal(first.ok, true);
  const ledger = applied([card('a'), card('b')], first);
  const second = park(ledger, 'b', 'a');
  assert.equal(second.ok, false);
  assert.match(second.reason, /cycle.*b -> a -> b/);
  assert.equal(cardColumn(ledger[0], ledger), 'blocked');
});

test('a longer loop through a dependsOn gate is refused too', () => {
  const tasks = [card('a', { dependsOn: ['b'] }), card('b'), card('c')];
  const c = park(tasks, 'c', 'a');
  assert.equal(c.ok, true);
  const ledger = applied(tasks, c);
  const loop = park(ledger, 'b', 'c');
  assert.equal(loop.ok, false);
  assert.match(loop.reason, /cycle/);
});

test('a chain that does not return is still accepted', () => {
  const tasks = applied([card('a'), card('b'), card('c')], park([card('a'), card('b'), card('c')], 'a', 'b'));
  assert.equal(park(tasks, 'b', 'c').ok, true);
});

test('a stale park on a done card does not make a Boss dependsOn circular', () => {
  const tasks = [card('d', { status: 'done', workerWait: { kind: 'card', id: 'x' } }), card('x')];
  const plan = planTaskMessage({ act: 'task-patch', body: { id: 'x', dependsOn: ['d'] }, sender: 'god', isBoss: true, tasks, now: NOW, poolWorkers: 3 });
  assert.equal(plan.ok, true);
  const doneTarget = [card('p', { workerWait: { kind: 'card', id: 'q' } }), card('q', { status: 'done' })];
  const plan2 = planTaskMessage({ act: 'task-patch', body: { id: 'q', dependsOn: ['p'] }, sender: 'god', isBoss: true, tasks: doneTarget, now: NOW, poolWorkers: 3 });
  assert.equal(plan2.ok, true);
});

test('the Boss adding a dependsOn that closes a worker park loop is refused', () => {
  const tasks = applied([card('a'), card('b')], park([card('a'), card('b')], 'a', 'b'));
  const plan = planTaskMessage({ act: 'task-patch', body: { id: 'b', dependsOn: ['a'] }, sender: 'god', isBoss: true, tasks, now: NOW, poolWorkers: 3 });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /ircular/);
});
