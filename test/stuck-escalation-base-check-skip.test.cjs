'use strict';
/**
 * Card 2504 follow-up: the stuck escalator skips a card that waits on the harness's red-on-base check.
 * Drives StuckEscalator wired as sendTodoNudge in src/main/index.ts does (open set from openCards,
 * hold check, nudged after each nudge), not only openCards on its own.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { openCards } = loadTs('src/main/todoNudge.ts');
const { StuckEscalator, STUCK_NUDGE_LIMIT, stuckSetKey } = loadTs('src/main/stuckEscalation.ts');

const W = 'bulba';
const card = (id, extra = {}) => ({ id, title: 'T ' + id, assignee: W, status: 'doing', ...extra });
const CHECKING = { baseCheck: { by: W, since: '2026-12-10T06:00:00-06:00' } };

/** sendTodoNudge from src/main/index.ts: the open set from openCards, the hold check, then a counted nudge.
 *  The nudge goes out only when the harness has a card to name, as TodoNudger does. */
function rig(ledger) {
  const sent = [];
  const esc = new StuckEscalator({ send: (m) => sent.push(m), log: () => {}, name: () => 'Bulba', now: () => 0 });
  const nudges = [];
  const stop = () => {
    const open = openCards(W, ledger);
    if (open.length === 0) return;
    if (esc.holds(W, open)) return;
    nudges.push(open.map((c) => c.id));
    esc.nudged(W, open);
  };
  return { esc, sent, nudges, stop };
}

test('control: an unchanged plain card is escalated at the nudge limit', () => {
  const r = rig([card('a')]);
  for (let i = 0; i < STUCK_NUDGE_LIMIT + 2; i++) r.stop();
  assert.equal(r.sent.length, 1, 'the Boss is asked once');
});

test('a lone card waiting on the base check is never nudged or escalated', () => {
  const r = rig([card('a', CHECKING)]);
  for (let i = 0; i < STUCK_NUDGE_LIMIT + 3; i++) r.stop();
  assert.deepEqual(r.nudges, []);
  assert.deepEqual(r.sent, []);
  assert.equal(r.esc.holds(W, openCards(W, [card('a', CHECKING)])), false);
});

test('a checking card is left out of the stuck set beside a plain card', () => {
  const ledger = [card('a', CHECKING), card('b', { status: 'todo' })];
  assert.equal(stuckSetKey(openCards(W, ledger)), 'b:todo:0');
  const r = rig(ledger);
  for (let i = 0; i < STUCK_NUDGE_LIMIT; i++) r.stop();
  assert.ok(r.nudges.every((n) => n.length === 1 && n[0] === 'b'), 'only b is ever named');
  assert.equal(r.sent.length, 1);
  assert.ok(!r.sent[0].body.includes('a:'), 'the Boss request does not list the checking card');
});

test('the count restarts clean once the check settles and the card returns', () => {
  const ledger = [card('a', CHECKING)];
  const r = rig(ledger);
  for (let i = 0; i < 5; i++) r.stop();
  delete ledger[0].baseCheck;
  for (let i = 0; i < STUCK_NUDGE_LIMIT - 1; i++) r.stop();
  assert.equal(r.sent.length, 0, 'waiting time did not count toward the limit');
  r.stop();
  assert.equal(r.sent.length, 1);
});
