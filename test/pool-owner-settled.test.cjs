'use strict';

// Card 1864: a release of an unstarted card from a quota-blocked owner is accepted, and a refusal names the blocker.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { poolOwnerBlocker } = loadTs('src/shared/poolOwnerSettled.ts');
const { normalizePoolEdit } = loadTs('src/main/taskPatch.ts');

const quotaBlocked = { dormant: true, liveSession: false, wakeQueued: false, mailWakes: false };

test('a quota-blocked dormant owner with no session, wake or mail is settled, so its unstarted card releases', () => {
  assert.equal(poolOwnerBlocker(quotaBlocked), true);
});

test('each blocker is named', () => {
  assert.match(poolOwnerBlocker({ ...quotaBlocked, dormant: false }), /not dormant/);
  assert.match(poolOwnerBlocker({ ...quotaBlocked, liveSession: true }), /live session/);
  assert.match(poolOwnerBlocker({ ...quotaBlocked, wakeQueued: true }), /queued wake request/);
  assert.match(poolOwnerBlocker({ ...quotaBlocked, mailWakes: true }), /unread mail/);
});

test('a release refused by an owner blocker says which blocker, not just "settled owner"', () => {
  const before = { id: 'c1', title: 'c1', status: 'todo', assignment: 'pool', assignee: 'quota-w', project: 'PokeCamp', kind: 'code', priority: 'medium', dependsOn: [], createdAt: '2026-12-05T08:00:00Z' };
  const settled = () => true;
  assert.equal(normalizePoolEdit({ ...before }, { assignment: 'pool' }, new Set(['quota-w']), settled, 'god'), undefined);
  const refused = normalizePoolEdit({ ...before }, { assignment: 'pool' }, new Set(['quota-w']), () => 'the owner has a live session', 'god');
  assert.match(refused, /live session/);
  assert.match(refused, /Releasing ownership/);
});
