'use strict';

// Card waiting on unfinished dependsOn cards is held blocked (blockedReason 'dependsOn') by the
// ledger write path itself, whoever created or patched it; released to todo when deps finish.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { isCardBlocked } = loadTs('src/shared/waitingOn.ts');

const card = (id, status, extra = {}) => ({
  id,
  status,
  title: `Task ${id}`,
  assignee: 'w1',
  dependsOn: [],
  createdAt: '2026-12-06T00:00:00Z',
  ...extra
});

async function freshHive(t, label) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `md-deps-hold-${label}-`));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  return hive;
}

const byId = (hive, id) => hive.tasks().tasks.find((x) => x.id === id);

test('task-create of a todo card with an unfinished dependency derives blocked from dependsOn', async (t) => {
  const hive = await freshHive(t, 'create');
  hive.writeTasks([card('dep-open', 'doing')]);
  assert.equal(hive.addTask(card('waiter', 'todo', { dependsOn: ['dep-open'] })), true);
  const stored = byId(hive, 'waiter');
  assert.equal(stored.status, 'todo');
  assert.equal(isCardBlocked(stored, hive.tasks().tasks), true);
});

test('a legacy blocked card with dependsOn still derives blocked', async (t) => {
  const hive = await freshHive(t, 'create-blocked');
  hive.writeTasks([card('dep-open', 'todo')]);
  assert.equal(hive.addTask(card('waiter', 'blocked', { dependsOn: ['dep-open'] })), true);
  assert.equal(isCardBlocked(byId(hive, 'waiter'), hive.tasks().tasks), true);
});

test('a todo card whose dependencies are all done stays todo with no hold', async (t) => {
  const hive = await freshHive(t, 'all-done');
  hive.writeTasks([card('dep-done', 'done')]);
  assert.equal(hive.addTask(card('free', 'todo', { dependsOn: ['dep-done'] })), true);
  const stored = byId(hive, 'free');
  assert.equal(stored.status, 'todo');
  assert.equal(stored.blockedReason, undefined);
});

test('task-patch adding an unfinished dependsOn to a todo card derives blocked', async (t) => {
  const hive = await freshHive(t, 'patch-deps');
  hive.writeTasks([card('dep-open', 'todo'), card('target', 'todo')]);
  assert.equal(hive.patchTask('target', { dependsOn: ['dep-open'] }), true);
  const stored = byId(hive, 'target');
  assert.equal(stored.status, 'todo');
  assert.equal(isCardBlocked(stored, hive.tasks().tasks), true);
});

test('a doing card with an unfinished dependency is not changed by the hold', async (t) => {
  const hive = await freshHive(t, 'doing');
  hive.writeTasks([card('dep-open', 'todo'), card('working', 'doing', { dependsOn: ['dep-open'] })]);
  const stored = byId(hive, 'working');
  assert.equal(stored.status, 'doing');
  assert.equal(stored.blockedReason, undefined);
});

test('a blocked card held for another reason keeps its own blockedReason', async (t) => {
  const hive = await freshHive(t, 'other-reason');
  hive.writeTasks([
    card('dep-open', 'todo'),
    card('held', 'blocked', { dependsOn: ['dep-open'], blockedReason: 'waiting on a Lime decision' })
  ]);
  const stored = byId(hive, 'held');
  assert.equal(stored.status, 'blocked');
  assert.equal(stored.blockedReason, 'waiting on a Lime decision');
});

test('the card becomes workable when its last dependency is done', async (t) => {
  const hive = await freshHive(t, 'release');
  hive.writeTasks([card('dep-last', 'doing'), card('waiter', 'todo', { dependsOn: ['dep-last'] })]);
  assert.equal(isCardBlocked(byId(hive, 'waiter'), hive.tasks().tasks), true);
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === 'dep-last' ? { ...x, status: 'done', merge: false } : x)));
  const released = byId(hive, 'waiter');
  assert.equal(released.status, 'todo');
  assert.equal(isCardBlocked(released, hive.tasks().tasks), false);
});

test('existing todo card whose dependency is unfinished derives blocked', async (t) => {
  const hive = await freshHive(t, 'migrate');
  const root = hive.root();
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({
    tasks: [card('dep-open', 'doing'), card('old-waiter', 'todo', { dependsOn: ['dep-open'] })]
  }));
  hive.autoUnblockDependents();
  const stored = byId(hive, 'old-waiter');
  assert.equal(stored.status, 'todo');
  assert.equal(isCardBlocked(stored, hive.tasks().tasks), true);
});
