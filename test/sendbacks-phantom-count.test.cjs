'use strict';

// sendBacks feeds tierWalk (src/shared/modelTiers.ts): a hard card with sendBacks >= 1 starts
// its next fresh session on the top tier. Only a real send-back may count: a Boss rework
// message, or the Boss reopening a done card. A human answer to an ASK is a reply, not a
// send-back, however the card later leaves blocked (wwr-feltlib-anim-archetypes, 11-29).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-11-29T21:27:34Z';
const plan = (card, body, sender = 'god') => planTaskMessage({ act: 'task-patch', body, sender, isBoss: sender === 'god' || sender === 'harness', tasks: [card], now: NOW });
const asked = { q: 'Where should the monster study scripts live?', a: 'a', answeredAt: '2026-11-29T20:57:16.943Z', askedAt: '2026-11-29T20:54:13.312Z' };

test('the Boss moving an answered blocked card to todo counts no send-back', () => {
  const p = plan({ id: 'x', status: 'blocked', humanQA: [asked] }, { id: 'x', status: 'todo', assignee: 'w1' });
  assert.equal(p.ok, true);
  assert.equal(p.patch.sendBacks, undefined);
  assert.equal(p.patch.sendBackHistory, undefined);
});

test('the worker setting an answered blocked card to doing counts no send-back', () => {
  const p = plan({ id: 'x', status: 'blocked', assignee: 'w1', humanQA: [asked] }, { id: 'x', status: 'doing' }, 'w1');
  assert.equal(p.ok, true);
  assert.equal(p.patch.sendBacks, undefined);
});

test('an old answer is not recounted when a later blocked card goes back to todo', () => {
  const p = plan({ id: 'x', status: 'blocked', sendBacks: 1, humanQA: [asked] }, { id: 'x', status: 'todo' });
  assert.equal(p.patch.sendBacks, undefined, 'the count stays where it was');
});

test('the Boss reopening a done card counts one send-back', () => {
  const p = plan({ id: 'x', status: 'done', humanQA: [asked] }, { id: 'x', status: 'todo', notesAppend: 'reopened: the strike range is wrong' });
  assert.equal(p.ok, true);
  assert.equal(p.patch.sendBacks, 1);
  assert.equal(p.patch.sendBackHistory.length, 1);
  assert.equal(p.patch.sendBackHistory[0].when, NOW);
  assert.match(p.patch.sendBackHistory[0].answer, /strike range/);
});

test('a status-less patch on a done card counts nothing', () => {
  const p = plan({ id: 'x', status: 'done' }, { id: 'x', notesAppend: 'merged' });
  assert.equal(p.patch.sendBacks, undefined);
});

async function floor(t, card, extraTasks = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sendbacks-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', dependsOn: [], createdAt: '2026-11-29T00:00:00Z', humanQA: [{ q: 'A or B?', a: 'a', answeredAt: 'x' }], ...card }, ...extraTasks]);
  return { hive, card: () => hive.tasks().tasks.find((x) => x.id === 'c') };
}

test('a routed human answer that unblocks the card counts no send-back', async (t) => {
  const { hive, card } = await floor(t, {});
  hive.routeHumanAnswer('c', 'A or B?', 'a');
  assert.equal(card().status, 'todo');
  assert.equal(card().sendBacks ?? 0, 0);
});

test('a routed human answer on a dependency-blocked card counts no send-back', async (t) => {
  const dep = { id: 'dep-1', title: 'Prereq', status: 'todo', assignee: 'w1', dependsOn: [], createdAt: '2026-11-29T00:00:00Z' };
  const { hive, card } = await floor(t, { dependsOn: ['dep-1'] }, [dep]);
  hive.routeHumanAnswer('c', 'A or B?', 'a');
  assert.equal(card().status, 'blocked');
  assert.equal(card().sendBacks ?? 0, 0);
});
