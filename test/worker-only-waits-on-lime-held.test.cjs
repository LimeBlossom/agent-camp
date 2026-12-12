'use strict';

// workerOnlyWaitsOnLime: held-done cards (review/verifying) and a worker park on another card keep a worker free; a live card does not.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim, workerOnlyWaitsOnLime } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-10T01:00:00Z';
const card = (id, extra = {}) => ({ id, title: id, status: 'doing', assignee: 'bulba', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code', ...extra });
const asking = card('ask', { humanQA: [{ q: 'A or B?', askedAt: NOW }] });
const next = card('next', { status: 'todo', assignee: undefined, assignment: 'pool' });
const worker = { id: 'bulba', dormant: false, restorable: true, live: true, idle: true, startInFlight: false, onHold: false, quotaHeld: false, wakingMail: false, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'], needs: [] };
const claim = (cards) => planPoolClaim(cards, { workers: [worker] });

test('open ask plus a held-done card (review): only waiting on Lime, claims the next card', () => {
  const held = card('held', { review: { by: 'snivy' } });
  assert.equal(workerOnlyWaitsOnLime('bulba', [asking, held, next]), true);
  assert.equal(claim([asking, held, next])?.assignee, 'bulba');
});

test('open ask plus a held-done card (verifying): same', () => {
  const held = card('held', { verifying: { by: 'x' } });
  assert.equal(workerOnlyWaitsOnLime('bulba', [asking, held, next]), true);
});

test('held-done card alone has no open ask: not waiting on Lime', () => {
  const held = card('held', { review: { by: 'snivy' } });
  assert.equal(workerOnlyWaitsOnLime('bulba', [held, next]), false);
});

test('open ask plus a live doing card: busy, no claim', () => {
  const live = card('live');
  assert.equal(workerOnlyWaitsOnLime('bulba', [asking, live, next]), false);
  assert.equal(claim([asking, live, next]), null);
});

test('open ask plus a card parked on another open card: held, then busy once that card is done', () => {
  const parked = card('parked', { workerWait: { kind: 'card', id: 'other' } });
  const other = card('other', { assignee: 'someone' });
  assert.equal(workerOnlyWaitsOnLime('bulba', [asking, parked, other, next]), true);
  assert.equal(claim([asking, parked, other, next])?.assignee, 'bulba');
  const released = { ...other, status: 'done' };
  assert.equal(workerOnlyWaitsOnLime('bulba', [asking, parked, released, next]), false);
  assert.equal(claim([asking, parked, released, next]), null);
});
