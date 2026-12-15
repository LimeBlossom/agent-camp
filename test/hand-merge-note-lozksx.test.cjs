'use strict';

// Card lozksx: the HAND_MERGE_NOTE hold path and markCardMerged rewriting a HAND_MERGE_NOTE line.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { HAND_MERGE_NOTE } = loadTs('src/main/mergeNote.ts');

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const TARGET = 'lime/local';

async function hiveWith(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hand-merge-lozksx-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks.map((x) => ({ title: x.id, dependsOn: [], createdAt: '2026-12-05T00:00:00Z', project: 'PokeCamp', ...x })));
  return hive;
}
const card = (hive, id) => hive.tasks().tasks.find((x) => x.id === id);

test('holdForBoss opens a typed review and notes the hand merge with the reason', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'doing', assignee: 'w1' }]);
  hive.holdForBoss('w1', 'god', { branch: 'w1/x', cardId: 'c1' }, 'held', 'merge review timed out');
  const c = card(hive, 'c1');
  assert.equal(c.status, 'todo', 'a doing card is handed off: stored todo (card 3390)');
  assert.ok(c.handedOff, 'hand-off stamped');
  assert.ok(c.review && typeof c.review.requestedAt === 'string', 'typed review opened');
  assert.match(c.notes, /^\d{4}-\d\d-\d\d \d\d:\d\d CST held for a Boss hand merge \(merge review timed out\)$/);
});

test('holdForBoss on a card that is not doing sends it back to todo', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'done', assignee: 'w1' }]);
  hive.holdForBoss('w1', 'god', { branch: 'w1/x', cardId: 'c1' }, 'held', 'why');
  assert.equal(card(hive, 'c1').status, 'todo');
});

test('holdForBoss with no card id patches no card', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'doing', assignee: 'w1' }]);
  hive.holdForBoss('w1', 'god', { branch: 'w1/x' }, 'held', 'why');
  assert.equal(card(hive, 'c1').notes, undefined);
  assert.equal(card(hive, 'c1').review, undefined);
});

test('markCardMerged rewrites only the hand-merge line and keeps the rest', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'todo', assignee: 'w1',
    notes: `tests passing\n${HAND_MERGE_NOTE} (suite red)\nlater: check the rig` }]);
  hive.markCardMerged('c1', HEAD, TARGET);
  assert.equal(card(hive, 'c1').notes, `tests passing\nmerged ${HEAD.slice(0, 8)} into ${TARGET} (suite red)\nlater: check the rig`);
});

test('a hold then a hand merge: review.merged stamped and the note reads merged', async (t) => {
  const hive = await hiveWith(t, [{ id: 'c1', status: 'doing', assignee: 'w1' }]);
  hive.holdForBoss('w1', 'god', { branch: 'w1/x', cardId: 'c1' }, 'held', 'why');
  hive.markCardMerged('c1', HEAD, TARGET);
  const c = card(hive, 'c1');
  assert.deepEqual(c.review.merged, { head: HEAD, target: TARGET });
  assert.doesNotMatch(c.notes, /held for a Boss hand merge/);
  assert.match(c.notes, new RegExp(`merged ${HEAD.slice(0, 8)} into ${TARGET}`));
});
