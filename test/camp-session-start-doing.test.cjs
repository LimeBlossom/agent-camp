'use strict';

// A worker's session start moves its first open todo card to doing, so the Doing column counts
// the agents running a card. Blocked, done and dependency-held cards are never moved.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-session-start-doing-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks(cards);
  return hive;
}

const card = (over) => ({ assignee: 'w1', assignment: 'pool', status: 'todo', dependsOn: [], createdAt: '2026-12-05T00:00:00Z', ...over });
const statusOf = (hive, id) => hive.tasks().tasks.find((c) => c.id === id).status;

test('a pool-claimed todo card becomes doing when its session starts', async (t) => {
  const hive = await floor(t, [card({ id: 'pool' })]);
  assert.equal(hive.startedSessionOn('w1'), 'pool');
  assert.equal(statusOf(hive, 'pool'), 'doing');
});

test('a directly assigned todo card becomes doing on wake', async (t) => {
  const hive = await floor(t, [card({ id: 'direct', assignment: undefined })]);
  assert.equal(hive.startedSessionOn('w1'), 'direct');
  assert.equal(statusOf(hive, 'direct'), 'doing');
});

test('a blocked card is never moved by a session start', async (t) => {
  const hive = await floor(t, [card({ id: 'held', status: 'blocked' })]);
  assert.equal(hive.startedSessionOn('w1'), null);
  assert.equal(statusOf(hive, 'held'), 'blocked');
});

test('a done card, another agent\'s card and a dependency-held card are left alone', async (t) => {
  const hive = await floor(t, [
    card({ id: 'done', status: 'done' }),
    card({ id: 'theirs', assignee: 'w2' }),
    card({ id: 'waiting', dependsOn: ['missing-dep'] }),
  ]);
  assert.equal(hive.startedSessionOn('w1'), null);
  assert.equal(statusOf(hive, 'done'), 'done');
  assert.equal(statusOf(hive, 'theirs'), 'todo');
  assert.equal(statusOf(hive, 'waiting'), 'todo', 'a dependency wait stays todo and is derived-blocked');
});

test('a session that resumes a doing card leaves it doing and moves nothing', async (t) => {
  const hive = await floor(t, [card({ id: 'running', status: 'doing' }), card({ id: 'next', createdAt: '2026-12-06T00:00:00Z' })]);
  assert.equal(hive.startedSessionOn('w1'), null);
  assert.equal(statusOf(hive, 'running'), 'doing');
  assert.equal(statusOf(hive, 'next'), 'todo');
});

test('each agent running a card puts one card in doing', async (t) => {
  const hive = await floor(t, [card({ id: 'a' }), card({ id: 'b', assignee: 'w2' })]);
  hive.startedSessionOn('w1');
  hive.startedSessionOn('w2');
  const doing = hive.tasks().tasks.filter((c) => c.status === 'doing').length;
  assert.equal(doing, 2);
});
