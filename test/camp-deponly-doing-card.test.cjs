'use strict';
/**
 * Card task-20261206232800-deponly: a task-patch that only adds dependsOn to a doing card
 * adds a wait, it does not start the card, so it is accepted and the card derives blocked.
 * A patch that asks for status doing is still a start and is still refused while a dependency is open.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { cardColumn } = loadTs('src/shared/waitingOn.ts');

const NOW = '2026-12-09T12:00:00Z';
const card = (id, status, extra = {}) => ({ id, title: 'Task ' + id, status, assignee: 'snivy', dependsOn: [], ...extra });
const ledger = () => [card('upstream', 'doing', { assignee: 'grookey' }), card('waiter', 'doing')];

test('Boss: dependsOn with an unfinished dep onto a doing card is accepted and the card derives blocked', () => {
    const tasks = ledger();
  const plan = planTaskMessage({ act: 'task-patch', body: { id: 'waiter', dependsOn: ['upstream'] }, sender: 'god', isBoss: true, tasks, now: NOW });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.status, undefined, 'the patch sets no status');
  const after = tasks.map((c) => (c.id === 'waiter' ? { ...c, ...plan.patch } : c));
  const waiter = after.find((c) => c.id === 'waiter');
  assert.equal(waiter.status, 'doing');
  assert.equal(cardColumn(waiter, after), 'blocked');
});

test('a patch that asks for status doing with an unfinished dep is still refused', () => {
  const tasks = ledger();
  const plan = planTaskMessage({ act: 'task-patch', body: { id: 'waiter', status: 'doing', dependsOn: ['upstream'] }, sender: 'god', isBoss: true, tasks, now: NOW });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /dependencies are not done \(upstream\)/);
});
