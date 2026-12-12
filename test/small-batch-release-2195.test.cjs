'use strict';
// Card 2195: a small-lane batch shares one claim id, so a failed launch releases every card of it.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { releasableClaimCards, poolClaimReleasePatch } = loadTs('src/main/poolWakeRetry.ts');

const card = (id, extra = {}) => ({ id, status: 'todo', assignment: 'pool', assignee: 'ada', claimId: 'k', ...extra });

test('a failed launch releases every card of the batch claim, not only the first', () => {
  const cards = [card('x', { claimId: 'other', assignee: 'bea' }), card('a'), card('b'), card('c')];
  const ids = releasableClaimCards(cards, 'ada', 'k').map((c) => c.id);
  assert.deepEqual(ids, ['a', 'b', 'c']);
  const released = cards.map((c) => ids.includes(c.id) ? { ...c, ...poolClaimReleasePatch() } : c);
  assert.deepEqual(released.filter((c) => c.claimId === 'k' || c.assignee === 'ada'), []);
});

test('a member already started (doing) or owned by someone else is not released', () => {
  const cards = [card('a'), card('b', { status: 'doing' }), card('c', { assignee: 'bea' })];
  assert.deepEqual(releasableClaimCards(cards, 'ada', 'k').map((c) => c.id), ['a']);
});
