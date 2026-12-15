'use strict';

// A card the Camp gate declined for a failed rebase: a done at the same head is refused, and the pool keeps the card
// for the worker whose branch it is until its reservation ends.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { planPoolClaim, reservedFor } = loadTs('src/main/poolAssignment.ts');

const NOW = Date.parse('2026-12-14T23:00:00Z');
const LATER = new Date(NOW + 10 * 60_000).toISOString();
const EARLIER = new Date(NOW - 60_000).toISOString();

const CARD = 'rebase854';
const HEAD = 'a'.repeat(40);
const REASON = 'rebase onto lime/local stopped on a conflict in src/main/hive.ts';
const DECLINE = { repo: '/r', branch: `grookey/${CARD}`, head: HEAD, failing: [], reason: REASON, at: '2026-12-14T22:50:00Z' };
const card = (over = {}) => ({ id: CARD, title: 'T', assignee: 'w1', status: 'blocked', dependsOn: [], createdAt: '2026-12-14T10:00:00Z', suiteDecline: DECLINE, ...over });
const done = (sha) => planTaskMessage({
  act: 'task-patch', sender: 'god', isBoss: true, tasks: [card()], now: '2026-12-14T23:00:00Z',
  body: { id: CARD, status: 'done', result: 'ok' }, branchHead: () => ({ state: 'head', sha })
});

test('a done at the head a gate rebase could not land is refused with the rebase reason', () => {
  const p = done(HEAD);
  assert.equal(p.ok, false);
  assert.match(p.reason, /could not land/);
  assert.match(p.reason, /conflict in src\/main\/hive\.ts/);
  assert.match(p.reason, /Rebase the branch onto the target/);
});

test('a done after the branch moved past the rebase decline is not refused', () => {
  const p = done('b'.repeat(40));
  assert.equal(p.ok, true, p.reason);
});

const PROJECT = 'PokeCamp';
const pool = (id, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: '2026-12-14T10:00:00Z', project: PROJECT, assignment: 'pool', kind: 'code', ...extra });
const worker = (id) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: [PROJECT] });
const claim = (cards, workers, now = NOW) => {
  const m = planPoolClaim(cards, { workers, now });
  return m ? [m.cardId, m.assignee] : null;
};

test('reservedFor names the preferred worker only until preferredUntil passes', () => {
  assert.equal(reservedFor(pool('c', { preferredAssignee: 'w1', preferredUntil: LATER }), NOW), 'w1');
  assert.equal(reservedFor(pool('c', { preferredAssignee: 'w1', preferredUntil: EARLIER }), NOW), null);
  assert.equal(reservedFor(pool('c', { preferredAssignee: 'w1' }), NOW), null);
  assert.equal(reservedFor(pool('c', { preferredUntil: LATER }), NOW), null);
});

test('a reserved card goes to its worker when that worker is free', () => {
  assert.deepEqual(claim([pool('c', { preferredAssignee: 'w2', preferredUntil: LATER })], [worker('w1'), worker('w2')]), ['c', 'w2']);
});

test('a reserved card is not given to another worker while its own worker is busy', () => {
  assert.equal(claim([pool('c', { preferredAssignee: 'w2', preferredUntil: LATER })], [worker('w1')]), null);
});

test('the busy reservation does not stop other cards from being claimed', () => {
  assert.deepEqual(claim([pool('a', { preferredAssignee: 'w2', preferredUntil: LATER }), pool('b')], [worker('w1')]), ['b', 'w1']);
});

test('after the reservation ends any free worker may claim the card', () => {
  assert.deepEqual(claim([pool('c', { preferredAssignee: 'w2', preferredUntil: EARLIER })], [worker('w1')]), ['c', 'w1']);
});
