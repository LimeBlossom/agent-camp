'use strict';

// card 2048: the phone's Tasks view filters and sorts with the desktop Tasks panel's shared module
// (src/shared/tasksFilter.ts). The server applies it to the board on each /api/state poll; the page sends its choices.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { phoneSnapshot, phoneTasksView, phoneTasksPanel } = loadTs('src/main/phone.ts');
const { DEFAULT_TASKS_VIEW, POOL_ASSIGNEE } = loadTs('src/shared/tasksFilter.ts');

const card = (over) => ({ id: 'bmt-x', title: 'Plain', status: 'todo', assignee: '', priority: 'medium', createdAt: '2026-12-01T00:00:00.000Z', ...over });
const BOARD = [
  card({ id: 'bmt-1', title: 'WWR: fix the lobby', project: 'WWR', assignee: 'alpha', priority: 'high', createdAt: '2026-12-01T00:00:00.000Z' }),
  card({ id: 'bmt-2', title: 'SphereSurvivors: boss timing', assignee: 'beta', priority: 'medium', createdAt: '2026-12-03T00:00:00.000Z' }),
  card({ id: 'bmt-3', title: 'Refactor the parser', priority: 5, createdAt: '2026-12-02T00:00:00.000Z' }),
  card({ id: 'CCT-44', title: 'Cards in the lobby', project: 'CCT', assignee: 'alpha', priority: 'low', createdAt: '2026-12-04T00:00:00.000Z' }),
  card({ id: 'bmt-5', title: 'Untagged chore', priority: 'low', createdAt: '2026-11-30T00:00:00.000Z' }),
  card({ id: 'bmt-6', title: 'Shelved card', priority: 'high', backloggedAt: '2026-12-05T00:00:00.000Z', createdAt: '2026-12-05T00:00:00.000Z' }),
];

function snap(view, tasks = BOARD) {
  return phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks }), patchTask: () => false,
    sendToGod: () => {}, enqueue: () => false,
  }, 'build', view);
}
const ids = (s) => s.board.map((t) => t.id);

test('the Tasks view query parses to the shared view; no query or an unreadable one is the default view', () => {
  assert.deepEqual(phoneTasksView(null), DEFAULT_TASKS_VIEW);
  assert.deepEqual(phoneTasksView('{not json'), DEFAULT_TASKS_VIEW);
  const v = phoneTasksView(JSON.stringify({ project: 'WWR', assignee: POOL_ASSIGNEE, priority: 'high', query: 'lobby', sort: 'newest' }));
  assert.equal(v.project, 'WWR');
  assert.equal(v.assignee, POOL_ASSIGNEE);
  assert.equal(v.priority, 'high');
  assert.equal(v.query, 'lobby');
  assert.equal(v.sort, 'newest');
});

test('with no view the board lists every live card by priority, then harness order; backlogged cards are left out and not counted', () => {
  const s = snap(undefined);
  assert.deepEqual(ids(s), ['bmt-1', 'bmt-3', 'bmt-2', 'CCT-44', 'bmt-5']);
  assert.equal(s.boardTotal, 5);
});

test('project, assignee (Pool), priority and search filter the board on the server, and combine', () => {
  const view = (over) => ({ ...DEFAULT_TASKS_VIEW, ...over });
  assert.deepEqual(ids(snap(view({ project: 'WWR' }))), ['bmt-1']);
  assert.deepEqual(ids(snap(view({ assignee: POOL_ASSIGNEE }))), ['bmt-3', 'bmt-5']);
  assert.deepEqual(ids(snap(view({ priority: 'high' }))), ['bmt-1', 'bmt-3'], 'a dot number 5 reads as high');
  assert.deepEqual(ids(snap(view({ query: 'LOBBY' }))), ['bmt-1', 'CCT-44'], 'search matches title, case-insensitively');
  assert.deepEqual(ids(snap(view({ project: 'CCT', priority: 'low' }))), ['CCT-44']);
  assert.equal(snap(view({ project: 'WWR' })).boardTotal, 5, 'boardTotal stays the whole board');
});

test('newest and oldest sort the board by createdAt; the default ranks by priority', () => {
  assert.deepEqual(ids(snap({ ...DEFAULT_TASKS_VIEW, sort: 'newest' })), ['CCT-44', 'bmt-2', 'bmt-3', 'bmt-1', 'bmt-5']);
  assert.deepEqual(ids(snap({ ...DEFAULT_TASKS_VIEW, sort: 'oldest' })), ['bmt-5', 'bmt-1', 'bmt-3', 'bmt-2', 'CCT-44']);
  assert.deepEqual(ids(snap({ ...DEFAULT_TASKS_VIEW, sort: 'default' })), ['bmt-1', 'bmt-3', 'bmt-2', 'CCT-44', 'bmt-5']);
});

test('the filter options come from the whole board, so choosing one filter never hides the others', () => {
  const s = snap({ ...DEFAULT_TASKS_VIEW, project: 'WWR' });
  const projects = s.taskOptions.projects.map((p) => p.project);
  assert.deepEqual([...projects].sort(), ['CCT', 'WWR'], 'only the cards\' project fields make chips, never title prefixes');
  assert.deepEqual(s.taskOptions.priorities, { next: 0, high: 2, medium: 1, low: 2 });
  const assignees = s.taskOptions.assignees;
  assert.equal(assignees.find((a) => a.assignee === 'unassigned').count, 2);
  assert.equal(assignees.find((a) => a.assignee === 'alpha').count, 2);
});

test('phoneTasksPanel applies the same view to any board entries (the page-test fake uses it)', () => {
  const entries = BOARD.filter((t) => !t.backloggedAt).map((t) => ({ id: t.id, title: t.title, status: 'todo', assignee: t.assignee || '', project: t.project || 'Other', createdAt: t.createdAt, priority: t.priority, startedAt: '', doneAt: '', updatedAt: '' }));
  const panel = phoneTasksPanel(entries, { ...DEFAULT_TASKS_VIEW, priority: 'low' });
  assert.deepEqual(panel.board.map((t) => t.id), ['CCT-44', 'bmt-5']);
  assert.equal(panel.boardTotal, 5);
});

test('ask and board project is the card field only when it is a real project; title prefixes and unknown names are blank', () => {
  const tasks = [
    card({ id: 'a1', title: 'Camp: pick one', project: 'PokeCamp', questions: [{ q: 'Which?', askedAt: '2026-12-01T00:00:00.000Z', a: null }] }),
    card({ id: 'a2', title: 'Jail: other words', project: 'NotListed', questions: [{ q: 'Which?', askedAt: '2026-12-01T00:00:00.000Z', a: null }] }),
  ];
  const s = phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks }), patchTask: () => false,
    sendToGod: () => {}, enqueue: () => false, projects: () => ['PokeCamp', 'WWR'],
  }, 'build', DEFAULT_TASKS_VIEW);
  assert.deepEqual(s.board.map((t) => t.project), ['PokeCamp', '']);
  assert.deepEqual(s.taskOptions.projects.map((p) => p.project), ['PokeCamp']);
  assert.ok(s.asks.every((a) => a.project === 'PokeCamp' || a.project === ''), JSON.stringify(s.asks.map((a) => a.project)));
});
