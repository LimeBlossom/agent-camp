'use strict';

// Card task-20261211083603-loe2p6: the kanban and phone task lists put a next card above older high cards.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { DEFAULT_TASKS_VIEW, viewTasks } = loadTs('src/shared/tasksFilter.ts');
const { kanbanColumns } = loadTs('src/shared/kanbanColumns.ts');
const { phoneTasksPanel } = loadTs('src/main/phone.ts');

const ids = (list) => list.map((t) => t.id);
const entry = (id, status, priority, createdAt) => ({
  id, title: id, status, assignee: '', project: '', createdAt, startedAt: '', doneAt: '', updatedAt: '', priority
});

// Harness order is oldest first: two older high cards, then a newer next card, a medium and a low.
const BOARD = [
  entry('high-old', 'todo', 'high', '2026-12-01T00:00:00.000Z'),
  entry('low-old', 'todo', 'low', '2026-12-02T00:00:00.000Z'),
  entry('high-mid', 'todo', 'high', '2026-12-03T00:00:00.000Z'),
  entry('next-new', 'todo', 'next', '2026-12-10T00:00:00.000Z'),
  entry('medium-new', 'todo', 'medium', '2026-12-11T00:00:00.000Z')
];
const RANKED = ['next-new', 'high-old', 'high-mid', 'medium-new', 'low-old'];

test('a kanban column in the default sort puts a next card above older high cards', () => {
  const todo = kanbanColumns(BOARD).columns.find((c) => c.key === 'todo');
  assert.deepEqual(ids(viewTasks(todo.cards, DEFAULT_TASKS_VIEW)), RANKED);
});

test('the phone board the status sort groups is served in priority order', () => {
  assert.deepEqual(ids(phoneTasksPanel(BOARD, DEFAULT_TASKS_VIEW).board), RANKED);
});

test('newest and oldest stay date sorts, ignoring priority', () => {
  assert.deepEqual(ids(viewTasks(BOARD, { ...DEFAULT_TASKS_VIEW, sort: 'oldest' })), ids(BOARD));
});

test('done cards keep the harness order, whatever their priority', () => {
  const done = [entry('d-low', 'done', 'low', '2026-12-01T00:00:00.000Z'), entry('d-next', 'done', 'next', '2026-12-02T00:00:00.000Z')];
  assert.deepEqual(ids(viewTasks(done, DEFAULT_TASKS_VIEW)), ['d-low', 'd-next']);
});
