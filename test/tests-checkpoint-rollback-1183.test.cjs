'use strict';

/**
 * Follow-up to card 1183: when the fresh restart fails after the checkpoint settled, the settle is rolled back
 * through a new `unsettle(cardId, agentId)` dep, but only while the card is still the one this signal settled:
 * open, same assignee, same testsReady head, checkpoint settled for that assignee. A newer signal's settle, a
 * reassignment or a closed card is left alone (an unconditional clear caused a double restart). The rollback
 * and the mail release are independent: one throwing never skips the other, and the original error is what
 * the signal-failed ledger event records.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');

const SONNET = { provider: 'claude', model: 'claude-sonnet-4-6' };
const READY = { branch: 'charmander/red', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

function rig(over = {}) {
  const s = { order: [], ledger: [], unsettled: [], released: 0, ...over };
  s.card = { id: 'c1', assignee: 'charmander', status: 'doing', testsReady: { head: READY.head } };
  const cp = createTestsCheckpoint({
    agent: () => ({ id: 'charmander', name: 'Charmander', isGod: false, role: 'Senior Software Developer', current: SONNET, walk: [SONNET], live: true }),
    card: () => s.card,
    writeHandoff: async () => {},
    settle: (cardId, note, outcome, head) => { s.order.push('settle'); s.card.testsCheckpoint = { state: 'done', askedAt: 'x', resolvedAt: 'y', assignee: s.card.assignee, head }; },
    unsettle: (cardId, agentId) => { s.order.push('unsettle'); s.unsettled.push({ cardId, agentId }); if (s.unsettleThrows) throw new Error('unsettle boom'); s.card.testsCheckpoint = undefined; },
    holdMail: () => {},
    turnsHeld: () => false,
    releaseMail: () => { s.order.push('release'); s.released++; if (s.releaseThrows) throw new Error('release boom'); },
    tell: () => {},
    switcher: { freshRestart: async () => { if (s.duringRestart) s.duringRestart(s); if (s.restartThrows) throw new Error('restart failed'); return s.result ?? { ok: false, state: 'refused' }; } },
    ledger: (ev) => s.ledger.push(ev)
  });
  return { s, cp };
}

async function observed(cp) {
  const unhandled = [];
  const h = (e) => unhandled.push(e);
  process.on('unhandledRejection', h);
  await cp.observe('charmander', 'c1', READY);
  await new Promise((r) => setImmediate(r));
  process.off('unhandledRejection', h);
  assert.deepEqual(unhandled, []);
}
const failed = (s) => s.ledger.find((e) => e.phase === 'signal-failed');

test('card 1183 rollback: a restart that throws unsettles the checkpoint it settled and releases the mail', async () => {
  const { s, cp } = rig({ restartThrows: true });
  await observed(cp);
  assert.deepEqual(s.unsettled, [{ cardId: 'c1', agentId: 'charmander' }]);
  assert.equal(s.card.testsCheckpoint, undefined);
  assert.equal(s.released, 1);
  assert.match(failed(s).error, /restart failed/);
});

test('card 1183 rollback: a restart that is not ok unsettles the checkpoint it settled and releases the mail', async () => {
  const { s, cp } = rig({ result: { ok: false, state: 'refused' } });
  await cp.onSignal('charmander', 'c1', READY);
  assert.equal(s.unsettled.length, 1);
  assert.equal(s.card.testsCheckpoint, undefined);
  assert.equal(s.released, 1);
});

test('card 1183 rollback: a successful restart leaves the checkpoint settled', async () => {
  const { s, cp } = rig({ result: { ok: true, state: 'applied' } });
  await cp.onSignal('charmander', 'c1', READY);
  assert.deepEqual(s.unsettled, []);
  assert.ok(s.card.testsCheckpoint);
});

test('card 1183 rollback: a head change during the failed restart keeps the newer signal settled checkpoint', async () => {
  const newer = { state: 'done', askedAt: 'n', resolvedAt: 'n', assignee: 'charmander', head: 'ffffffffffff' };
  for (const restartThrows of [true, false]) {
    const { s, cp } = rig({ restartThrows, duringRestart: (x) => { x.card.testsReady = { head: 'ffffffffffff' }; x.card.testsCheckpoint = newer; } });
    await observed(cp);
    assert.deepEqual(s.unsettled, [], 'throw=' + restartThrows);
    assert.equal(s.card.testsCheckpoint, newer);
  }
});

test('card 1183 rollback: a reassignment during the failed restart is not unsettled for the new assignee', async () => {
  for (const restartThrows of [true, false]) {
    const { s, cp } = rig({ restartThrows, duringRestart: (x) => { x.card.assignee = 'squirtle'; x.card.testsCheckpoint = { state: 'done', askedAt: 'n', assignee: 'squirtle' }; } });
    await observed(cp);
    assert.deepEqual(s.unsettled, [], 'throw=' + restartThrows);
    assert.equal(s.card.testsCheckpoint.assignee, 'squirtle');
  }
});

test('card 1183 rollback: a card closed during the failed restart is not reopened by the rollback', async () => {
  for (const restartThrows of [true, false]) {
    const { s, cp } = rig({ restartThrows, duringRestart: (x) => { x.card.status = 'done'; } });
    await observed(cp);
    assert.deepEqual(s.unsettled, [], 'throw=' + restartThrows);
    assert.ok(s.card.testsCheckpoint);
  }
});

test('card 1183 rollback: an unsettle that throws still releases the mail and the ledger records the restart error', async () => {
  const { s, cp } = rig({ restartThrows: true, unsettleThrows: true });
  await observed(cp);
  assert.equal(s.released, 1);
  assert.match(failed(s).error, /restart failed/);
});

test('card 1183 rollback: a releaseMail that throws still unsettles and the ledger records the restart error', async () => {
  const { s, cp } = rig({ restartThrows: true, releaseThrows: true });
  await observed(cp);
  assert.equal(s.unsettled.length, 1);
  assert.match(failed(s).error, /restart failed/);
});

test('card 1183 rollback: after a rolled back restart the next signal for the same head runs again', async () => {
  const { s, cp } = rig({ restartThrows: true });
  await observed(cp);
  s.restartThrows = false; s.result = { ok: true, state: 'switching' };
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, true);
});
