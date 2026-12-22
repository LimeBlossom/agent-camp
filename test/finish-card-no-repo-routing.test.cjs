'use strict';

// A done marked noRepo on a card with no project or branch closes with merge:false; an untyped code card's done does not.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { memoryHive } = require('../test-support/memory-hive.cjs');

async function setup(card) {
  const mh = memoryHive();
  const { hive, home } = mh;
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'r1', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'card-1', title: 'Research', assignee: 'w1', status: 'doing', kind: 'research', dependsOn: [], createdAt: '2026-12-09T00:00:00.000Z', ...card }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  mh.store.mkdirp(path.join(outbox, '.sent'));
  return { mh, hive, home, outbox };
}

async function drainDone(extra) {
  const { mh, hive, home, outbox } = await setup({});
  mh.store.writeText(path.join(outbox, 'done-card-1.json'), JSON.stringify({ to: 'boss', act: 'done', cardId: 'card-1', subject: 'card-1 done', body: 'finished', ...extra }));
  hive.drainOutboxes(path.join(home, 'hive', 'agents'));
  return hive.ledgerTasks().find((c) => c.id === 'card-1');
}

test('a noRepo done on a card with no project closes with merge:false', async () => {
  assert.equal((await drainDone({ noRepo: true })).merge, false);
});

test('an untyped code card done without the noRepo mark is not closed as merge:false', async () => {
  assert.notEqual((await drainDone({})).merge, false);
});
