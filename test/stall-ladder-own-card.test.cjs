'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { ladderWorkForSession } = loadTs('src/main/stallLadder.ts');

// Seen Dec 20 6 pm: bulbasaur-muek49ok's own card waited on a Unity run, so only its other todo cards were pending.
// The nudge could name none of them (one card per session), so every 2-minute idle window ended in a forced restart
// that resumed the same card: five restarts in 14 minutes.
test('a session whose own card is open is not laddered for cards its nudge cannot name', () => {
  const pending = { taskIds: ['other-a', 'other-b'], messageIds: [] };
  assert.equal(ladderWorkForSession(pending, { open: ['own', 'other-a', 'other-b'], nameable: ['own'] }), null);
});

test('mail still drives the ladder when the cards are dropped', () => {
  const pending = { taskIds: ['other-a'], messageIds: ['m1'] };
  assert.deepEqual(ladderWorkForSession(pending, { open: ['own', 'other-a'], nameable: ['own'] }), { taskIds: [], messageIds: ['m1'] });
});

test('the session own card stays pending when it is the one stalled', () => {
  const pending = { taskIds: ['own', 'other-a'], messageIds: [] };
  assert.deepEqual(ladderWorkForSession(pending, { open: ['own', 'other-a'], nameable: ['own'] }), { taskIds: ['own'], messageIds: [] });
});

test('a session done with its card keeps every pending card, so the restart can start a fresh session for the next', () => {
  const pending = { taskIds: ['next'], messageIds: [] };
  assert.equal(ladderWorkForSession(pending, { open: ['next'], nameable: [] }), pending);
});

test('an untracked or resident session (every open card nameable) is unchanged', () => {
  const pending = { taskIds: ['a', 'b'], messageIds: [] };
  assert.equal(ladderWorkForSession(pending, { open: ['a', 'b'], nameable: ['a', 'b'] }), pending);
  assert.equal(ladderWorkForSession(null, { open: ['a'], nameable: ['a'] }), null);
});
