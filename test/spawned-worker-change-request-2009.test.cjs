'use strict';

/**
 * Card 2009 follow-up: a change request on a merge ask (on_approve) for a single-card spawned
 * worker's card, through routeHumanAnswer. Pilot pool: the card goes to the pool with the answer in
 * its notes and the worker is archived. Pool off: the answer takes the unchanged path.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const Q = 'Merge the palette change to main?';
const CHANGE = 'make the palette warmer first';
const BASE = { dependsOn: [], createdAt: '2026-12-05T00:00:00Z', title: 'Card' };
const APPROVE_ACTION = { type: 'merge', repo: '/r', worktree: '/w', branch: 'bulbasaur/c-1', target: 'main', head: 'abc1234', q: Q, askedAt: '2026-12-05T01:00:00Z' };

/** A hive on a temp home: a Boss, a single-card spawned worker w-sp (for c-1) and a free worker. */
async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-change-req-2009-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w-sp', name: 'Spawned', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w-free', name: 'Free', provider: 'claude', cwd: home });
  hive.recordSpawnedFor('w-sp', ['c-1']);
  hive.writeTasks([{
    ...BASE, id: 'c-1', status: 'blocked', assignee: 'w-sp', assignment: 'manual',
    humanQA: [{ q: Q, a: undefined, askedAt: '2026-12-05T01:00:00Z' }], approveAction: APPROVE_ACTION
  }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c-1');
  const registry = () => hive.registry().agents;
  return { hive, card, registry };
}

test('a change request on a single-card worker merge ask releases the card to the pool and archives the worker (behaviour)', async (t) => {
  const { hive, card, registry } = await floor(t);
  const routed = hive.routeHumanAnswer('c-1', Q, CHANGE);
  assert.deepEqual(routed, { assignee: null, boss: true }, 'the Boss is mailed, the worker is not');
  assert.equal(card().status, 'todo');
  assert.equal(card().assignment, 'pool');
  assert.equal(card().assignee, '');
  assert.match(card().notes, /Change request from Lime/);
  assert.match(card().notes, new RegExp(CHANGE));
  assert.match(card().notes, /w-sp archived/);
  assert.equal(registry()['w-sp'].archived, true, 'the single-card worker is archived');
  assert.equal(registry()['w-free'].archived, false, 'an unrelated worker is untouched');
  assert.equal(hive.inbox('w-sp').length, 0, 'the retired worker is not mailed the request');
  // Card 2396: the harness released the card, so the Boss reads it as one digest line, not an inbox wake.
  assert.equal(hive.inbox('god-1').length, 0, 'the Boss inbox is not woken');
  assert.equal(filedDigest(hive, 'god-1').length, 1, 'the Boss is told once');
  assert.match(filedDigest(hive, 'god-1')[0].body, /released the card to the pool/);
});
