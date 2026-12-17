'use strict';

/** loojw1 review: a head run that resolves after the card moved on must produce no settlement, mail or restart. */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');

const READY = { branch: 'old/fix', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

function rig(cardState) {
  const s = { settled: [], handoffs: [], fresh: [], held: [] };
  let release;
  const gate = new Promise((r) => { release = r; });
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    agent: () => ({ id: 'old', name: 'Old', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: () => cardState.card,
    writeHandoff: async (id) => { s.handoffs.push(id); },
    settle: (cardId, note) => { s.settled.push({ cardId, note }); },
    holdMail: (id) => { s.held.push(id); },
    releaseMail: () => {},
    tell: () => {},
    holdsFix: async () => { await gate; return cardState.fixed; },
    switcher: { freshRestart: async (id) => { s.fresh.push(id); return { ok: true, state: 'switching' }; } },
    ledger: () => {}
  });
  return { s, cp, release };
}

for (const fixed of [true, false]) {
  for (const [name, mutate] of [
    ['reassigned', (c) => { c.card = { id: 'c1', assignee: 'new' }; }],
    ['replaced head', (c) => { c.card = { id: 'c1', assignee: 'old', testsReady: { head: 'ffff00001111' } }; }],
    ['settled', (c) => { c.card = { id: 'c1', assignee: 'old', testsReady: { head: READY.head }, testsCheckpoint: { state: 'done', assignee: 'old', head: READY.head } }; }],
    ['closed', (c) => { c.card = { id: 'c1', assignee: 'old', status: 'done' }; }]
  ]) {
    test(`a stale head result (${name}, fixed=${fixed}) settles, mails and restarts nothing`, async () => {
      const c = { card: { id: 'c1', assignee: 'old', testsReady: { head: READY.head } }, fixed };
      const { s, cp, release } = rig(c);
      const p = cp.onSignal('old', 'c1', READY);
      mutate(c);
      release();
      const r = await p;
      assert.equal(r.fired, false);
      assert.deepEqual([s.settled.length, s.handoffs.length, s.held.length, s.fresh.length], [0, 0, 0, 0]);
    });
  }
}

test('an unchanged card still restarts on a red head', async () => {
  const c = { card: { id: 'c1', assignee: 'old', testsReady: { head: READY.head } }, fixed: false };
  const { s, cp, release } = rig(c);
  const p = cp.onSignal('old', 'c1', READY);
  release();
  assert.equal((await p).fired, true);
  assert.equal(s.fresh.length, 1);
});
