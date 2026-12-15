'use strict';

// card 2154: the Tasks filter's "Waiting on" dimension, derived from card fields (never a stored flag).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');

const tf = loadTs('src/shared/tasksFilter.ts');
const { waitingOn, waitingReasons, waitingCounts, waitingCountsOver, WAITING_ON, filterTasks, viewTasks, DEFAULT_TASKS_VIEW, loadTasksView, isFilterActive, clearFilters, activeGroupValue } = tf;
const { phoneTasksView, phoneTasksPanel } = loadTs('src/main/phone.ts');

const card = (over) => ({ id: 'c', title: 'T', status: 'todo', priority: 'medium', createdAt: '2026-12-01T00:00:00.000Z', dependsOn: [], ...over });
const OPEN = [{ q: 'ok?' }];
const BOARD = [
  card({ id: 'dep', status: 'doing', assignee: 'a1' }),
  card({ id: 'lime-todo', humanQA: OPEN }),
  card({ id: 'lime-blocked', status: 'blocked', humanQA: OPEN, assignee: 'a1' }),
  card({ id: 'lime-doing', status: 'doing', humanQA: OPEN, assignee: 'a1' }),
  card({ id: 'answered', status: 'doing', assignee: 'a1', humanQA: [{ q: 'x', a: 'y' }] }),
  card({ id: 'dismissed', status: 'todo', assignment: 'pool', humanQA: [{ q: 'x', dismissedAt: '2026-12-02T00:00:00.000Z' }] }),
  card({ id: 'on-card', dependsOn: ['dep'] }),
  card({ id: 'on-missing', dependsOn: ['gone'] }),
  card({ id: 'dep-done-todo', dependsOn: ['fin'], assignment: 'pool' }),
  card({ id: 'fin', status: 'done' }),
  card({ id: 'pool', assignment: 'pool' }),
  card({ id: 'assigned-todo', assignee: 'a2' }),
  card({ id: 'blocked-plain', status: 'blocked' }),
];
const reason = (id) => waitingOn(BOARD.find((c) => c.id === id), BOARD);

test('an open ask is Lime, whatever the status, and beats an unmet dependency', () => {
  for (const id of ['lime-todo', 'lime-blocked', 'lime-doing']) assert.equal(reason(id), 'lime', id);
  assert.equal(waitingOn(card({ humanQA: OPEN, dependsOn: ['dep'] }), BOARD), 'lime');
});
test('answered and dismissed asks are not open', () => {
  assert.equal(reason('answered'), 'progress');
  assert.equal(reason('dismissed'), 'worker');
});
test('an unfinished dependsOn (or a missing card) is another card', () => {
  assert.equal(reason('on-card'), 'card');
  assert.equal(reason('on-missing'), 'card');
  assert.equal(reason('dep-done-todo'), 'worker', 'a finished dependency no longer blocks');
});
test('todo with no ask or open dependency is a worker, pool or assigned; doing is in progress', () => {
  assert.equal(reason('pool'), 'worker');
  assert.equal(reason('assigned-todo'), 'worker');
  assert.equal(reason('dep'), 'progress');
});
test('done and plain blocked cards wait on nothing', () => {
  assert.equal(reason('fin'), null);
  assert.equal(reason('blocked-plain'), null);
});
test('a parked or reviewing doing/todo card is not in progress or waiting on a worker (loofig)', () => {
  const b = [card({ id: 'p', status: 'doing', workerWait: { kind: 'restart' } }), card({ id: 'r', status: 'todo', bossReview: true, backloggedAt: '2026-01-01' }), card({ id: 'o', status: 'doing' }), card({ id: 'pc', status: 'doing', workerWait: { kind: 'card', id: 'o' } })];
  const w = (id) => waitingOn(b.find((c) => c.id === id), b);
  assert.equal(w('p'), null);
  assert.equal(w('o'), 'progress');
  assert.equal(w('pc'), 'card');
});
test('counts per reason over the board', () => {
  assert.deepEqual(waitingCounts(BOARD), { lime: 3, card: 2, worker: 4, progress: 2 });
});
test('view.waiting filters with the reasons map and combines with other filters', () => {
  const reasons = waitingReasons(BOARD);
  const ids = (l) => l.map((t) => t.id);
  assert.deepEqual(ids(filterTasks(BOARD, { ...DEFAULT_TASKS_VIEW, waiting: 'lime' }, reasons)), ['lime-todo', 'lime-blocked', 'lime-doing']);
  assert.deepEqual(ids(viewTasks(BOARD, { ...DEFAULT_TASKS_VIEW, waiting: 'lime', assignee: 'a1' }, reasons)), ['lime-blocked', 'lime-doing']);
  assert.equal(filterTasks(BOARD, DEFAULT_TASKS_VIEW, reasons).length, BOARD.length);
});
test('rows carrying a waitingOn field filter without a map (the phone board)', () => {
  const rows = BOARD.map((c) => ({ ...c, waitingOn: waitingOn(c, BOARD) }));
  assert.equal(filterTasks(rows, { ...DEFAULT_TASKS_VIEW, waiting: 'worker' }).length, 4);
});
test('the view stores waiting, counts as an active filter, clears, and survives load', () => {
  const v = { ...DEFAULT_TASKS_VIEW, waiting: 'lime' };
  assert.equal(isFilterActive(v), true);
  assert.equal(clearFilters(v).waiting, null);
  assert.equal(activeGroupValue(v, 'waiting'), 'lime');
  assert.equal(loadTasksView({ getItem: () => JSON.stringify({ waiting: 'lime' }) }).waiting, 'lime');
  assert.equal(loadTasksView({ getItem: () => JSON.stringify({ waiting: 'bogus' }) }).waiting, null);
  assert.equal(DEFAULT_TASKS_VIEW.open.waiting, false);
});
test('waiting chips follow the board column: a raw doing/todo card shown in Review is neither progress nor worker', () => {
  const { cardColumn } = loadTs('src/shared/waitingOn.ts');
  const b = [card({ id: 'rd', status: 'doing', assignee: 'a1', review: { at: 'x' } }), card({ id: 'rt', status: 'todo', verifying: true }), card({ id: 'ok', status: 'doing', assignee: 'a1' })];
  assert.equal(cardColumn(b[0], b), 'review');
  const reasons = waitingReasons(b);
  assert.equal(reasons.get('rd'), null);
  assert.equal(reasons.get('rt'), null);
  assert.equal(reasons.get('ok'), 'progress');
  assert.equal(waitingOn(b[0], b), null);
});
test('phone: server derives each entry\'s reason, filters by ?tv waiting, and counts the whole board', () => {
  const entries = BOARD.map((c) => ({ id: c.id, title: c.title, status: c.status, assignee: c.assignee || '', project: 'Other', createdAt: c.createdAt, startedAt: '', doneAt: '', updatedAt: '', priority: 'medium', waitingOn: waitingOn(c, BOARD) }));
  const view = phoneTasksView(JSON.stringify({ waiting: 'lime' }));
  assert.equal(view.waiting, 'lime');
  const panel = phoneTasksPanel(entries, view);
  assert.deepEqual(panel.board.map((e) => e.id), ['lime-todo', 'lime-blocked', 'lime-doing']);
  assert.deepEqual(panel.taskOptions.waiting, { lime: 3, card: 2, worker: 4, progress: 2 });
});
test('each chip count equals the cards its filter shows, with an off-board dependency', () => {
  // Ledger holds cards the board omits (Backlog, a dismissed done card); board cards may depend on them.
  const ledger = [
    ...BOARD,
    card({ id: 'backlog-dep', status: 'backlog' }),
    card({ id: 'on-backlog', dependsOn: ['backlog-dep'] }),
    card({ id: 'dismissed-dep', status: 'doing', assignee: 'a1' }),
    card({ id: 'on-dismissed', status: 'doing', assignee: 'a1', dependsOn: ['dismissed-dep'] }),
  ];
  const offBoard = new Set(['backlog-dep', 'dismissed-dep']);
  const onBoard = ledger.filter((c) => !offBoard.has(c.id));
  const reasons = waitingReasons(ledger);
  const counts = waitingCountsOver(onBoard, reasons);
  for (const w of WAITING_ON) {
    const shown = filterTasks(onBoard, { ...DEFAULT_TASKS_VIEW, waiting: w }, reasons);
    assert.equal(counts[w], shown.length, 'chip ' + w + ' matches its filter');
  }
  assert.equal(reasons.get('on-backlog'), 'card', 'an off-board dependency still blocks');
  assert.ok(counts.card >= 4);
});

