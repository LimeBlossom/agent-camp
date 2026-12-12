'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { rosterHasAgent } = loadTs('src/main/rosterHasAgent.ts');

test('an agent with a live or restorable roster row has a session', () => {
  const snap = { agents: [{ id: 'a' }], restorable: [{ id: 'b' }] };
  assert.equal(rosterHasAgent(snap, 'a'), true);
  assert.equal(rosterHasAgent(snap, 'b'), true);
  assert.equal(rosterHasAgent(snap, 'c'), false);
});

test('a missing snapshot, malformed rows and an empty id have no session', () => {
  assert.equal(rosterHasAgent(null, 'a'), false);
  assert.equal(rosterHasAgent({ agents: 'x', restorable: [null, 7, { id: 3 }] }, 'a'), false);
  assert.equal(rosterHasAgent({ agents: [{ id: '' }] }, ''), false);
});
