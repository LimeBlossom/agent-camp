'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function spawnRows(t, meta) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-spawn-card-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  const who = { name: 'Worker', provider: 'claude', cwd: home, ...meta };
  await hive.ensureAgent(who);
  return { hive, who, rows: async () => { await hive.appends.flush(); return hive.logTail(50).filter((r) => r.kind === 'spawn'); } };
}

test('the spawn row names the card the session starts on', async (t) => {
  const { hive, who, rows } = await spawnRows(t, { id: 'bulbasaur', isDispatcher: true });
  const [first] = await rows();
  assert.equal('cardId' in first, false, 'no card yet');
  assert.equal(hive.addTask({ id: 'task-20261222092705-639', title: 'Fix the thing', status: 'todo', dependsOn: [], assignee: 'bulbasaur' }), true);
  await hive.ensureAgent(who);
  assert.equal((await rows()).at(-1).cardId, 'task-20261222092705-639');
});

test('a spawn request puts its cards on the worker before the spawn row is written', () => {
  assert.match(indexSource(), /role: 'worker',\s+cwd,\s+\.\.\.\(spawnedFor\.cards\.length \? \{ spawnedFor: spawnedFor\.cards \}/);
});

test('a worker spawned for a card names it before the card is assigned to it', async (t) => {
  const { rows } = await spawnRows(t, { id: 'worker-x', spawnedFor: ['task-20261222092705-639'] });
  assert.equal((await rows())[0].cardId, 'task-20261222092705-639');
});
