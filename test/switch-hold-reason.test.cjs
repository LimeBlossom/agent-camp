'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { holdReason, quotaBlocked, isQuotaHold, SwitchHoldClock, STALE_SWITCH_MS, HOLD_LABELS } = loadTs('src/main/quotaWatch.ts');
const { fleetHoldReason, fleetQuotaBlocked } = loadTs('src/main/fleetEngine.ts');

const none = { has: () => false };
const only = (id) => ({ has: (k) => k === id });
const state = (over) => ({ id: 'a', checkpointRestarts: none, limitWaits: none, pendingSwitches: none, engineLimitHits: none, agyRefused: false, engineExhausted: false, ...over });

test('a pending switch or checkpoint restart is named as such and is not quota-blocked', () => {
  const sw = state({ pendingSwitches: only('a') });
  assert.equal(holdReason(sw), 'model-switch');
  assert.equal(quotaBlocked(sw), false);
  assert.equal(fleetQuotaBlocked(sw, false), false);
  const cp = state({ checkpointRestarts: only('a') });
  assert.equal(holdReason(cp), 'checkpoint-restart');
  assert.equal(quotaBlocked(cp), false);
  assert.match(HOLD_LABELS['checkpoint-restart'], /checkpoint restart pending/);
  assert.match(HOLD_LABELS['model-switch'], /model switch pending/);
});

test('real limits name themselves and stay quota-blocked', () => {
  assert.equal(holdReason(state({ limitWaits: only('a') })), 'limit-wait');
  assert.equal(holdReason(state({ engine: 'x', engineLimitHits: only('x') })), 'engine-limit');
  assert.equal(holdReason(state({ agyRefused: true })), 'agy-refused');
  for (const r of ['limit-wait', 'engine-limit', 'agy-refused']) assert.equal(isQuotaHold(r), true);
  assert.equal(quotaBlocked(state({ limitWaits: only('a') })), true);
  assert.equal(holdReason(state()), null);
});

test('a running wake ignores holds keyed to the PTY session', () => {
  assert.equal(fleetHoldReason(state({ pendingSwitches: only('a') }), true), null);
});

test('a switch held past the bound is stale; a fresh one and a cleared one are not', () => {
  const c = new SwitchHoldClock();
  c.observe('a', true, 1000);
  assert.equal(c.stale('a', 1000 + STALE_SWITCH_MS - 1), false);
  c.observe('a', true, 5000);
  assert.equal(c.stale('a', 1000 + STALE_SWITCH_MS), true);
  c.observe('a', false, 2_000_000);
  assert.equal(c.stale('a', 9_000_000), false);
  c.observe('a', true, 3_000_000);
  assert.equal(c.stale('a', 3_000_001), false);
});
