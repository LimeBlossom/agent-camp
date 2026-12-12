'use strict';

// Every place Camp lists or counts blocked cards leaves out a shelved (backlogged)
// card. These feed the real helpers a blocked card with backloggedAt set.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { withoutBacklog } = loadTs('src/shared/backlog.ts');
const { kanbanColumns } = loadTs('src/shared/kanbanColumns.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');
const { pickCards } = loadTs('src/main/handoff.ts');
const { resolveDoneCard } = loadTs('src/main/doneCard.ts');

const waiting = { id: 'waiting', title: 'Waiting on approval', status: 'blocked', assignee: 'ada' };
const rmjc = { id: 'backlog-20261203233949-rmjc', title: 'Killing junk beasts resource', status: 'blocked', assignee: 'ada', backloggedAt: '2026-12-03T23:39:49Z' };
const restored = { id: 'restored', title: 'Restored work', status: 'blocked', assignee: 'ada', backloggedAt: null };
const todo = { id: 'todo1', title: 'A todo', status: 'todo', assignee: 'ada' };
const ALL = [waiting, rmjc, restored, todo];

test('withoutBacklog drops shelved cards and keeps restored ones', () => {
  assert.deepEqual(withoutBacklog(ALL).map((t) => t.id), ['waiting', 'restored', 'todo1']);
});

test('Kanban: the Blocked column and the header count leave out a shelved card', () => {
  const { total, columns } = kanbanColumns(ALL);
  assert.equal(total, 3);
  const blocked = columns.find((c) => c.key === 'blocked');
  assert.deepEqual(blocked.cards.map((t) => t.id), ['waiting', 'restored']);
  assert.ok(!columns.some((c) => c.cards.some((t) => t.id === rmjc.id)));
});

test('my-tasks.md does not list a shelved card', () => {
  const out = renderTaskView({ tasks: ALL, agentId: 'ada', isBoss: false, tasksPath: '/x/tasks.json' });
  assert.match(out, /Waiting on approval/);
  assert.doesNotMatch(out, /Killing junk beasts/);
  const boss = renderTaskView({ tasks: ALL, agentId: 'boss', isBoss: true, tasksPath: '/x/tasks.json' });
  assert.doesNotMatch(boss, /Killing junk beasts/);
});

test('the handoff note neither lists nor counts a shelved card as blocked', () => {
  const r = pickCards(ALL, 'ada');
  assert.ok(!r.cards.some((c) => c.id === rmjc.id));
  assert.equal(r.hiddenBlocked, 0 + (pickCards([waiting, restored], 'ada').hiddenBlocked));
});

test('a done message does not resolve to a shelved card as the only blocked card', () => {
  const r = resolveDoneCard('ada', { subject: 'done', body: 'finished' }, [rmjc], []);
  assert.equal(r.card, null);
});

test('Kanban fed parseTasks output: a shelved card stays out of every column and does not wait on the human', () => {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  let parseTasks, waitsOnHuman;
  try { ({ parseTasks, waitsOnHuman } = loadTs('src/renderer/src/components/TasksKanban.tsx')); } finally { delete globalThis.window; }
  const asked = { q: 'approve?' };
  const raw = { tasks: [
    { id: 'shelved', title: 'Shelved', status: 'blocked', assignee: 'ada', backloggedAt: '2026-12-03T23:39:49Z', humanQA: [asked] },
    { id: 'waiting2', title: 'Waiting', status: 'blocked', assignee: 'ada', humanQA: [asked] },
    { id: 'todo2', title: 'Todo', status: 'todo', assignee: 'ada' }
  ] };
  const parsed = parseTasks(raw);
  const { total, columns } = kanbanColumns(parsed);
  assert.equal(total, 2);
  assert.ok(!columns.some((c) => c.cards.some((t) => t.id === 'shelved')));
  assert.deepEqual(columns.find((c) => c.key === 'blocked').cards.map((t) => t.id), ['waiting2']);
  assert.equal(waitsOnHuman(parsed.find((t) => t.id === 'shelved')), false);
  assert.equal(waitsOnHuman(parsed.find((t) => t.id === 'waiting2')), true);
});
