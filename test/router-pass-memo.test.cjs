'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { resolveDoneCard, resolveDoneCardCached } = loadTs('src/main/doneCard.ts');

const card = (id, extra = {}) => ({ id, assignee: 'w1', status: 'doing', title: id, ...extra });

test('a repeat resolution of the same done against the same ledger is answered from the memo', () => {
  const tasks = [card('task-1')];
  const wake = [];
  const msg = { act: 'done', subject: 'task-1 done', body: 'ok' };
  const first = resolveDoneCardCached('w1', msg, tasks, wake);
  assert.equal(resolveDoneCardCached('w1', msg, tasks, wake), first);
  assert.deepEqual(first, resolveDoneCard('w1', msg, tasks, wake));
});

test('a new ledger array, an edited message or another sender resolves again', () => {
  const msg = { act: 'done', subject: 'task-1 done', body: 'ok' };
  const wake = [];
  const one = resolveDoneCardCached('w1', msg, [card('task-1')], wake);
  assert.equal(one.card?.id, 'task-1');
  const moved = resolveDoneCardCached('w1', msg, [card('task-1', { assignee: 'w2' })], wake);
  assert.equal(moved.card, null);
  const tasks = [card('task-1'), card('task-2')];
  assert.equal(resolveDoneCardCached('w1', msg, tasks, wake).card?.id, 'task-1');
  msg.subject = 'task-2 done';
  assert.equal(resolveDoneCardCached('w1', msg, tasks, wake).card?.id, 'task-2');
  assert.equal(resolveDoneCardCached('w2', msg, tasks, wake).card, null);
});
