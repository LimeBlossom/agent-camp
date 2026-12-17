'use strict';

// Card task-20261207171320-2269: a testsReady that names every non-tests step uncovered has no failing
// test for the implementer to work against, so the checkpoint settles without a fresh implement session
// and without a "failing tests committed" note.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');

const base = { branch: 'charmander/fix', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

function rig(card) {
  const s = { settled: [], handoffs: [], fresh: [], held: [], told: [] };
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    agent: () => ({ id: 'charmander', name: 'Charmander', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: () => ({ id: 'c1', assignee: 'charmander', ...card }),
    writeHandoff: async (id) => { s.handoffs.push(id); },
    settle: (cardId, note) => { s.settled.push({ cardId, note }); },
    holdMail: (id) => { s.held.push(id); },
    releaseMail: () => {},
    tell: (id, cardId, body) => { s.told.push({ id, cardId, body }); },
    switcher: { freshRestart: async (id, reason) => { s.fresh.push({ id, reason }); return { ok: true, state: 'switching' }; } },
    ledger: () => {}
  });
  return { s, cp };
}

test('the only work step uncovered: no restart, no handoff, no mail, no "failing tests committed"', async () => {
  const { s, cp } = rig({});
  const r = await cp.onSignal('charmander', 'c1', { ...base, uncovered: [{ step: 1, why: 'a rebase and recapture changes no code' }] });
  assert.equal(r.fired, false);
  assert.equal(s.fresh.length, 0);
  assert.equal(s.handoffs.length, 0);
  assert.equal(s.held.length, 0);
  assert.equal(s.settled.length, 1, 'settled so it never repeats');
  assert.doesNotMatch(s.settled[0].note, /failing tests committed/);
  assert.equal(s.told.length, 1, 'the worker is told to continue, or it ends its turn waiting for a restart');
  assert.match(s.told[0].body, /Continue the card in this session/);
});

test('some work step covered: the implement restart runs as before', async () => {
  const two = { steps: [{ title: 'tests', kind: 'code' }, { title: 'a', kind: 'code' }, { title: 'b', kind: 'code' }] };
  const { s, cp } = rig(two);
  assert.equal((await cp.onSignal('charmander', 'c1', { ...base, uncovered: [{ step: 2, why: 'x' }] })).fired, true);
  assert.equal(s.fresh.length, 1);
});

test('uncovered [] (every step has a test): the implement restart runs as before', async () => {
  const { s, cp } = rig({});
  assert.equal((await cp.onSignal('charmander', 'c1', { ...base, uncovered: [] })).fired, true);
  assert.equal(s.fresh.length, 1);
});
