'use strict';

// Card 2259: the Boss releases a quota-blocked worker's cards to the pool, doing included, and a refusal names the rule that failed.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-07T10:48:00Z';
const card = (extra = {}) => ({
  id: 'c1', title: 'c1', status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW,
  project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: 'ada', ...extra
});
const patch = (tasks, body, ownerQuotaBlocked) => planTaskMessage({
  act: 'task-patch', body: { id: 'c1', ...body }, tasks, sender: 'god', isBoss: true, now: NOW,
  knownAgentIds: new Set(['god', 'ada']), bossId: 'god', headOnBranch: () => 'a'.repeat(40),
  poolOwnerSettled: () => 'ada still has a session', ...(ownerQuotaBlocked ? { ownerQuotaBlocked } : {})
});
const blocked = (id) => id === 'ada';

test('a doing card of a quota-blocked owner is released to the pool as todo, with or without status todo', () => {
  const doing = card({ status: 'doing', startedAt: '2026-12-07T09:00:00Z', claimStartedAt: '2026-12-07T09:00:00Z' });
  for (const body of [{ assignment: 'pool' }, { assignment: 'pool', status: 'todo' }]) {
    const r = patch([doing], body, blocked);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.patch.status, 'todo');
    assert.equal(r.patch.assignee, '');
  }
});

test('a started manual non-code todo card of a quota-blocked owner is released to the pool', () => {
  const manual = card({ kind: 'research', assignment: 'manual', startedAt: '2026-12-06T09:00:00Z' });
  const r = patch([manual], { assignment: 'pool', status: 'todo' }, blocked);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.patch.assignee, '');
});

test('the same releases are refused while the owner is not quota-blocked', () => {
  const doing = card({ status: 'doing', startedAt: '2026-12-07T09:00:00Z' });
  const r = patch([doing], { assignment: 'pool', status: 'todo' }, () => false);
  assert.equal(r.ok, false);
  assert.match(r.reason, /doing/);
});

test('a quota-blocked owner does not let the Boss release into a status other than todo', () => {
  const r = patch([card({ status: 'doing' })], { assignment: 'pool', status: 'done' }, blocked);
  assert.equal(r.ok, false);
});

test('a refusal never tells the Boss to send what the patch already sent', () => {
  const manual = card({ kind: 'research', assignment: 'manual' });
  const r = patch([manual], { assignment: 'pool', status: 'todo' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /Releasing ownership/);
  assert.match(r.reason, /manual/);
  assert.doesNotMatch(r.reason, /send assignment "pool"/);
  assert.doesNotMatch(r.reason, /Send \{assignment: "pool"\}/);
});

test('a doing refusal says the card is doing now, whatever status the patch sets', () => {
  const r = patch([card({ status: 'doing' })], { assignment: 'pool', status: 'todo' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /doing/);
  assert.doesNotMatch(r.reason, /not blocked or todo/);
});
