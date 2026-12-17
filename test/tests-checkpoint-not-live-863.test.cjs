'use strict';

/**
 * Card 863: a testsReady whose agent is not live (mid stall-restart) left the checkpoint unsettled forever:
 * eligible() returned null silently, and every done-refusal re-arm hit the same null. A landed testsReady must
 * always reach a settled checkpoint or tell the worker why not.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
const READY = { branch: 'tepig/fix', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

function rig(live) {
  const s = { settled: [], fresh: [], ledger: [], told: [] };
  const cp = createTestsCheckpoint({
    agent: () => ({ id: 'tepig', name: 'Tepig', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live }),
    card: () => ({ id: 'c1', assignee: 'tepig' }),
    writeHandoff: async () => {},
    settle: (cardId, note) => { s.settled.push({ cardId, note }); },
    holdMail: () => {},
    releaseMail: () => {},
    switcher: { freshRestart: async (id, reason) => { s.fresh.push({ id, reason }); return { ok: true, state: 'switching' }; } },
    tell: (id, cardId, body) => { s.told.push({ id, cardId, body }); },
    turnsHeld: () => false,
    ledger: (ev) => s.ledger.push(ev)
  });
  return { s, cp };
}

test('agent not live: checkpoint settles with no restart, worker told, ledger row', async () => {
  const { s, cp } = rig(false);
  const r = await cp.onSignal('tepig', 'c1', READY);
  assert.equal(r.fired, false);
  assert.equal(s.fresh.length, 0);
  assert.equal(s.settled.length, 1, 'never left pending');
  assert.doesNotMatch(s.settled[0].note, /failing tests committed;/);
  assert.equal(s.told.length, 1);
  assert.ok(s.ledger.some((e) => e.kind === 'tests-checkpoint' && e.phase === 'not-live'));
});

test('live agent still restarts', async () => {
  const { s, cp } = rig(true);
  assert.equal((await cp.onSignal('tepig', 'c1', READY)).fired, true);
  assert.equal(s.fresh.length, 1);
});
