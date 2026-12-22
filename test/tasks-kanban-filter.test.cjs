'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const {
  DEFAULT_TASKS_VIEW, POOL_ASSIGNEE, RETIRED_ASSIGNEE, filterTasks, sortTasks, viewTasks,
  columnCountLabel, isFilterActive, clearFilters, loadTasksView, saveTasksView, TASKS_VIEW_KEY,
  toggleGroup, activeGroupValue
} = loadTs('src/shared/tasksFilter.ts');
const { kanbanColumns } = loadTs('src/shared/kanbanColumns.ts');

function card(over) {
  return {
    id: 'bmt-1', title: 'Plain card', status: 'todo', priority: 'medium',
    createdAt: '2026-12-01T00:00:00.000Z', dependsOn: [], ...over
  };
}

const CARDS = [
  card({ id: 'bmt-1', title: 'WWR: fix the lobby', project: 'WWR', assignee: 'alpha', priority: 'high', createdAt: '2026-12-01T00:00:00.000Z', description: 'mentions zeta' }),
  card({ id: 'bmt-2', title: 'SphereSurvivors: boss timing', assignee: 'beta', priority: 'medium', createdAt: '2026-12-03T00:00:00.000Z' }),
  card({ id: 'bmt-3', title: 'Refactor the parser', assignment: 'pool', priority: 'high', createdAt: '2026-12-02T00:00:00.000Z' }),
  card({ id: 'CCT-44', title: 'Cards in the lobby', project: 'CCT', assignee: 'alpha', priority: 'low', createdAt: '2026-12-04T00:00:00.000Z' }),
  card({ id: 'bmt-5', title: 'Untagged chore', priority: 'low', createdAt: '2026-11-30T00:00:00.000Z' })
];
const ids = (list) => list.map((t) => t.id);

test('the default view shows every card, by priority then harness order', () => {
  assert.deepEqual(ids(viewTasks(CARDS, DEFAULT_TASKS_VIEW)), ['bmt-1', 'bmt-3', 'bmt-2', 'CCT-44', 'bmt-5']);
  assert.equal(isFilterActive(DEFAULT_TASKS_VIEW), false);
});

test('project filter matches the card project field only, never a title prefix', () => {
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, project: 'WWR' })), ['bmt-1']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, project: 'CCT' })), ['CCT-44']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, project: 'SphereSurvivors' })), []);
});

test('assignee filter matches one worker id; the Pool option matches cards with no assignee', () => {
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, assignee: 'alpha' })), ['bmt-1', 'CCT-44']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, assignee: POOL_ASSIGNEE })), ['bmt-3', 'bmt-5']);
});

test('priority filter matches the level: high, medium or low', () => {
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, priority: 'high' })), ['bmt-1', 'bmt-3']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, priority: 'medium' })), ['bmt-2']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, priority: 'low' })), ['CCT-44', 'bmt-5']);
});

test('a board card holds its dot number (5, 3, 1), and the level filter still reads it', () => {
  const board = [card({ id: 'a', priority: 5 }), card({ id: 'b', priority: 3 }), card({ id: 'c', priority: 1 })];
  assert.deepEqual(ids(filterTasks(board, { ...DEFAULT_TASKS_VIEW, priority: 'high' })), ['a']);
  assert.deepEqual(ids(filterTasks(board, { ...DEFAULT_TASKS_VIEW, priority: 'medium' })), ['b']);
  assert.deepEqual(ids(filterTasks(board, { ...DEFAULT_TASKS_VIEW, priority: 'low' })), ['c']);
});

test('search matches the card id and the title, case-insensitively, and not the description', () => {
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, query: 'CCT-4' })), ['CCT-44']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, query: 'LOBBY' })), ['bmt-1', 'CCT-44']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, query: '  parser  ' })), ['bmt-3']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, query: 'zeta' })), []);
});

test('filters combine with AND', () => {
  const view = { ...DEFAULT_TASKS_VIEW, assignee: 'alpha', priority: 'high' };
  assert.deepEqual(ids(filterTasks(CARDS, view)), ['bmt-1']);
  assert.deepEqual(ids(filterTasks(CARDS, { ...view, query: 'CCT' })), []);
  assert.deepEqual(ids(filterTasks(CARDS, { ...DEFAULT_TASKS_VIEW, project: 'WWR', priority: 'high' })), ['bmt-1']);
});

test('clearFilters resets every filter and keeps the sort', () => {
  const view = { project: 'WWR', assignee: 'alpha', priority: 'high', query: 'x', sort: 'newest', open: { project: true, assignee: false, priority: false, waiting: false, origin: false } };
  assert.deepEqual(clearFilters(view), { ...DEFAULT_TASKS_VIEW, sort: 'newest', open: { project: true, assignee: false, priority: false, waiting: false, origin: false } });
  assert.equal(isFilterActive(clearFilters(view)), false);
  assert.equal(isFilterActive({ ...DEFAULT_TASKS_VIEW, query: '  ' }), false);
});

test('newest and oldest sort by createdAt; default ranks by priority', () => {
  assert.deepEqual(ids(sortTasks(CARDS, 'newest')), ['CCT-44', 'bmt-2', 'bmt-3', 'bmt-1', 'bmt-5']);
  assert.deepEqual(ids(sortTasks(CARDS, 'oldest')), ['bmt-5', 'bmt-1', 'bmt-3', 'bmt-2', 'CCT-44']);
  assert.deepEqual(ids(sortTasks(CARDS, 'default')), ['bmt-1', 'bmt-3', 'bmt-2', 'CCT-44', 'bmt-5'], 'default ranks by priority, harness order within a level');
  assert.deepEqual(ids(CARDS), ['bmt-1', 'bmt-2', 'bmt-3', 'CCT-44', 'bmt-5'], 'sorting must not reorder the input');
});

test('the sort applies inside every kanban column, not across them', () => {
  const tasks = CARDS.map((t, i) => ({ ...t, status: i % 2 ? 'doing' : 'todo' }));
  const board = kanbanColumns(tasks);
  for (const col of board.columns) {
    const sorted = viewTasks(col.cards, { ...DEFAULT_TASKS_VIEW, sort: 'oldest' });
    assert.deepEqual(ids(sorted), ids([...col.cards].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))));
    assert.ok(sorted.every((t) => t.status === col.key), 'a column holds only its own status');
  }
  const todo = board.columns.find((c) => c.key === 'todo').cards;
  const newestFirst = [...todo].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  assert.deepEqual(ids(viewTasks(todo, { ...DEFAULT_TASKS_VIEW, sort: 'newest' })), ids(newestFirst));
});

test('the column header count shows shown of total only while a filter is active', () => {
  assert.equal(columnCountLabel(58, 58, false), '58');
  assert.equal(columnCountLabel(12, 58, true), '12 of 58');
  assert.equal(columnCountLabel(0, 58, true), '0 of 58');
});

test('the view round-trips through storage', () => {
  const store = new Map();
  const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const view = { project: 'WWR', assignee: POOL_ASSIGNEE, priority: 'high', waiting: null, origin: null, query: 'lobby', sort: 'oldest', open: { project: false, assignee: true, priority: false, waiting: false, origin: false } };
  saveTasksView(storage, view);
  assert.ok(store.has(TASKS_VIEW_KEY));
  assert.deepEqual(loadTasksView(storage), view);
  assert.deepEqual(loadTasksView(storage), view, 'a second load reads the same view');
});

test('a missing, corrupt or unknown stored view falls back to the default', () => {
  assert.deepEqual(loadTasksView(null), DEFAULT_TASKS_VIEW);
  assert.deepEqual(loadTasksView({ getItem: () => null }), DEFAULT_TASKS_VIEW);
  assert.deepEqual(loadTasksView({ getItem: () => '{not json' }), DEFAULT_TASKS_VIEW);
  assert.deepEqual(loadTasksView({ getItem: () => JSON.stringify({ sort: 'sideways', priority: 'urgent', query: 7 }) }), DEFAULT_TASKS_VIEW);
});

test('a saved priority number from before the level filter maps to its level; anything else resets it', () => {
  assert.equal(loadTasksView({ getItem: () => JSON.stringify({ priority: 5 }) }).priority, 'high');
  assert.equal(loadTasksView({ getItem: () => JSON.stringify({ priority: 1 }) }).priority, 'low');
  assert.equal(loadTasksView({ getItem: () => JSON.stringify({ priority: 9 }) }).priority, null);
  assert.equal(loadTasksView({ getItem: () => JSON.stringify({ priority: 'urgent' }) }).priority, null);
});

test('the kanban wires the bar, the persisted view and the counts through the shared module', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/TasksKanban.tsx'), 'utf8');
  assert.match(src, /from '@shared\/tasksFilter'/);
  assert.match(src, /loadTasksView\(/);
  assert.match(src, /saveTasksView\(/);
  assert.match(src, /columnCountLabel\(/);
});

test('every filter group starts collapsed, on a fresh view and on a stored view with no open state', () => {
  const collapsed = { project: false, assignee: false, priority: false, waiting: false, origin: false };
  assert.deepEqual(DEFAULT_TASKS_VIEW.open, collapsed);
  assert.deepEqual(loadTasksView(null).open, collapsed);
  assert.deepEqual(loadTasksView({ getItem: () => JSON.stringify({ project: 'WWR' }) }).open, collapsed);
});

test('toggleGroup expands then collapses one group and leaves the filters and the other groups alone', () => {
  const view = { ...DEFAULT_TASKS_VIEW, project: 'WWR' };
  const open = toggleGroup(view, 'project');
  assert.equal(open.open.project, true);
  assert.equal(open.open.assignee, false);
  assert.equal(open.open.priority, false);
  assert.equal(open.project, 'WWR');
  const closed = toggleGroup(open, 'project');
  assert.equal(closed.open.project, false);
  assert.equal(closed.project, 'WWR');
  assert.equal(view.open.project, false, 'toggleGroup returns a new view and does not mutate the old one');
});

test('a collapsed group still shows its active selection: project name, Pool, or priority level', () => {
  const project = { ...DEFAULT_TASKS_VIEW, project: 'WWR' };
  const pool = { ...DEFAULT_TASKS_VIEW, assignee: POOL_ASSIGNEE };
  const high = { ...DEFAULT_TASKS_VIEW, priority: 'high' };
  assert.equal(project.open.project, false);
  assert.equal(activeGroupValue(project, 'project'), 'WWR');
  assert.equal(activeGroupValue(pool, 'assignee'), POOL_ASSIGNEE);
  assert.equal(activeGroupValue(high, 'priority'), 'high');
  assert.equal(activeGroupValue(DEFAULT_TASKS_VIEW, 'project'), null, 'no selection reads as null (every project)');
  assert.equal(activeGroupValue(project, 'assignee'), null, 'a selection in one group does not leak into another');
});

test('the open state round-trips through storage; a non-boolean open flag reads as collapsed', () => {
  const store = new Map();
  const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const view = { ...DEFAULT_TASKS_VIEW, open: { project: false, assignee: true, priority: true, waiting: false, origin: false } };
  saveTasksView(storage, view);
  assert.deepEqual(loadTasksView(storage).open, { project: false, assignee: true, priority: true, waiting: false, origin: false });
  assert.deepEqual(loadTasksView({ getItem: () => JSON.stringify({ open: { project: 'yes', priority: 1 } }) }).open,
    { project: false, assignee: false, priority: false, waiting: false, origin: false });
});

test('the kanban wires collapsible filter groups: a header button with aria-expanded, toggleGroup and the active value', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/TasksKanban.tsx'), 'utf8');
  assert.match(src, /toggleGroup\(/);
  assert.match(src, /activeGroupValue\(/);
  assert.match(src, /aria-expanded=/);
});

test('a saved project that is no longer offered is dropped to every project', () => {
  const { dropStaleProject, boardProjectCounts, DEFAULT_TASKS_VIEW } = loadTs('src/shared/tasksFilter.ts');
  const chips = boardProjectCounts([card({ id: 'a', title: 'x', project: 'WWR' })], ['WWR', 'PokeCamp']);
  const stale = { ...DEFAULT_TASKS_VIEW, project: 'Camp' };
  assert.equal(dropStaleProject(stale, chips).project, null);
  const ok = { ...DEFAULT_TASKS_VIEW, project: 'WWR' };
  assert.equal(dropStaleProject(ok, chips), ok);
  const closed = { ...DEFAULT_TASKS_VIEW, project: 'PokeCamp' };
  assert.equal(dropStaleProject(closed, chips).project, null);
});

test('the stale-project drop waits for both the projects and the cards (load-order race)', () => {
  const { settleProjectFilter, boardProjectCounts, DEFAULT_TASKS_VIEW } = loadTs('src/shared/tasksFilter.ts');
  const saved = { ...DEFAULT_TASKS_VIEW, project: 'WWR' };
  const none = boardProjectCounts([], ['WWR']);
  assert.equal(settleProjectFilter(saved, { projects: true, tasks: false }, none), saved);
  assert.equal(settleProjectFilter(saved, { projects: false, tasks: true }, none), saved);
  assert.equal(settleProjectFilter(saved, { projects: true, tasks: true }, none).project, null);
  const loaded = boardProjectCounts([card({ id: 'a', title: 'x', project: 'WWR' })], ['WWR']);
  assert.equal(settleProjectFilter(saved, { projects: true, tasks: true }, loaded), saved);
});

test('the kanban applies the drop through settleProjectFilter, gated on the loaded cards', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/TasksKanban.tsx'), 'utf8');
  assert.match(src, /settleProjectFilter\(view, \{ projects: validProjects\.length > 0, tasks: tasksLoaded \}, projects\)/);
  assert.match(src, /setTasksLoaded\(true\)/);
  assert.match(src, /hiveProjects\(\)\.then\(setValidProjects\)/);
});

test('board project chips are the real projects only, counted by the project field', () => {
  const { boardProjectCounts } = loadTs('src/shared/tasksFilter.ts');
  const valid = ['WWR', 'PokeCamp', 'CCT'];
  const cards = [
    card({ id: 'a', title: 'Camp: x', project: 'PokeCamp' }),
    card({ id: 'b', title: 'Jail: y', project: 'PokeCamp' }),
    card({ id: 'c', title: 'WWR: z', project: 'WWR' }),
    card({ id: 'd', title: 'Stall: q' }),
    card({ id: 'e', title: 'Old', project: 'Telemetry' })
  ];
  assert.deepEqual(boardProjectCounts(cards, valid), [{ project: 'PokeCamp', count: 2 }, { project: 'WWR', count: 1 }]);
});

test('parseTasks keeps each card\'s project, so the project chips are counted from the cards', () => {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  let parseTasks;
  try { parseTasks = loadTs('src/renderer/src/components/TasksKanban.tsx').parseTasks; } finally { delete globalThis.window; }
  const { boardProjectCounts } = loadTs('src/shared/tasksFilter.ts');
  const cards = parseTasks({ tasks: [
    { id: 'a', title: 'A', status: 'todo', project: 'PokeCamp' },
    { id: 'b', title: 'B', status: 'todo', project: ' PokeCamp ' },
    { id: 'c', title: 'C', status: 'todo', project: 'WWR' },
    { id: 'd', title: 'D', status: 'todo' }
  ] });
  assert.deepEqual(cards.map((c) => c.project), ['PokeCamp', 'PokeCamp', 'WWR', undefined]);
  const chips = boardProjectCounts(cards, ['WWR', 'PokeCamp']);
  assert.deepEqual(JSON.parse(JSON.stringify(chips)), [{ project: 'PokeCamp', count: 2 }, { project: 'WWR', count: 1 }]);
});

test('Retired assignee filter matches every card of an archived worker, and only those', () => {
  const retired = new Set(['alpha']);
  const view = { ...DEFAULT_TASKS_VIEW, assignee: RETIRED_ASSIGNEE };
  assert.deepEqual(ids(filterTasks(CARDS, view, undefined, retired)), ['bmt-1', 'CCT-44']);
  assert.deepEqual(ids(viewTasks(CARDS, view, undefined, new Set())), []);
  assert.deepEqual(ids(filterTasks(CARDS, view)), []);
});

test('Retired view with an empty retired set stays an active filter, so the chip gate must keep it visible', () => {
  const view = { ...DEFAULT_TASKS_VIEW, assignee: RETIRED_ASSIGNEE };
  assert.deepEqual(ids(viewTasks(CARDS, view, undefined, new Set())), []);
  assert.equal(isFilterActive(view), true);
});

test('parseTasks never invents a createdAt, so a done card time cannot tick on each poll', async () => {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  let parseTasks;
  try { parseTasks = loadTs('src/renderer/src/components/TasksKanban.tsx').parseTasks; } finally { delete globalThis.window; }
  const raw = { tasks: [
    { id: 'a', title: 'A', status: 'done' },
    { id: 'b', title: 'B', status: 'done', createdAt: '2026-01-01T00:00:00Z' }
  ] };
  const first = parseTasks(raw);
  await new Promise((r) => setTimeout(r, 5));
  const second = parseTasks(raw);
  assert.equal(first[0].createdAt, '');
  assert.equal(second[0].createdAt, '');
  assert.equal(first[1].createdAt, '2026-01-01T00:00:00Z');
  assert.equal(second[1].createdAt, '2026-01-01T00:00:00Z');
});
