'use strict';

/** task-20261206021849-2021: Grookey kept working a card it set blocked; the row showed no task. */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { currentCard, cardTagsFor } = loadTs('src/shared/agentCurrentCard.ts');

const G = 'grookey';
const ledger = () => [
  { id: 'old-blk', title: 'Old', status: 'blocked', assignee: G, updatedAt: '2026-12-01T00:00:00Z' },
  { id: 'c1959', title: 'Shop dead', status: 'blocked', assignee: G, updatedAt: '2026-12-06T02:12:00Z' },
  { id: 'other', title: 'Other', status: 'blocked', assignee: 'x', updatedAt: '2026-12-06T03:00:00Z' }
];

test('a working agent with only blocked cards shows its latest-updated blocked card', () => {
  const c = currentCard(ledger(), G, { working: true });
  assert.equal(c.id, 'c1959');
  assert.equal(c.blocked, true);
});

test('an idle agent shows nothing', () => {
  assert.equal(currentCard(ledger(), G, { working: false }), null);
});

test('doing or startable todo wins over blocked', () => {
  const t = [...ledger(), { id: 'td', title: 'T', status: 'todo', assignee: G }];
  const c = currentCard(t, G, { working: true });
  assert.equal(c.id, 'td');
  assert.ok(!c.blocked);
});

test('the strip tag covers it', () => {
  const tags = cardTagsFor(ledger(), [{ id: G, status: 'working' }]);
  assert.deepEqual(tags[G].ids, ['c1959']);
});
