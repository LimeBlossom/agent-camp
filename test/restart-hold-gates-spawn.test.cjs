'use strict';

/**
 * camp-restart-hold-gates-every-start: with a restart pending, no agent start gets past
 * spawnAgentCore, the one door pty:spawn, the checkpoint wake, the handoff wake, the wake
 * requests, mail wakes and pool claims all use. Lime saw Grookey started at the tests
 * checkpoint while "new work is held".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { spawnHeldByRestart, holdsDormantWake } = loadTs('src/main/restartPending.ts');

const on = { kind: 'shutdown', since: '2026-12-05T04:00:00.000Z', by: 'god', inFlight: [], working: [] };
const todoOnly = [{ id: 'c1', status: 'todo' }];

test('a checkpoint respawn (todo card, no mail) is refused while the restart is pending', () => {
  assert.match(spawnHeldByRestart(on, { hasMail: false, cards: todoOnly }) ?? '', /shutdown/i);
});

test('the held start runs once the restart is cleared, and not before', () => {
  assert.ok(spawnHeldByRestart(on, { hasMail: false, cards: todoOnly }));
  assert.equal(spawnHeldByRestart(null, { hasMail: false, cards: todoOnly }), null);
});

test('card 2239: a doing card or waiting mail is held too, and starts after the restart', () => {
  assert.ok(spawnHeldByRestart(on, { hasMail: false, cards: [{ id: 'c1', status: 'doing' }] }));
  assert.ok(spawnHeldByRestart(on, { hasMail: true, cards: todoOnly }));
  assert.equal(spawnHeldByRestart(null, { hasMail: true, cards: [{ id: 'c1', status: 'doing' }] }), null);
});

test('the spawn gate and the wake scheduler share one predicate', () => {
  for (const hasMail of [false, true]) for (const cards of [[], todoOnly, [{ status: 'doing' }]]) {
    assert.equal(!!spawnHeldByRestart(on, { hasMail, cards }), holdsDormantWake(on, { live: false, hasMail, cards }));
  }
});
