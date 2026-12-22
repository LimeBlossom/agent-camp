const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { quietHoldStep, quietHeldBody, QUIET_HELD_ESCALATE_MS } = loadTs('src/main/stallLadder.ts');
const { OPS_STANDUP_MISSION } = loadTs('src/main/config.ts');

test('a new quiet set notifies once, an unchanged one waits for the limit, then escalates once', () => {
  let r = quietHoldStep(undefined, 'k', 1000);
  assert.equal(r.first, true);
  r = quietHoldStep(r.rec, 'k', 1000 + QUIET_HELD_ESCALATE_MS - 1);
  assert.deepEqual([r.first, r.escalate], [false, false]);
  r = quietHoldStep(r.rec, 'k', 1000 + QUIET_HELD_ESCALATE_MS);
  assert.equal(r.escalate, true);
  assert.equal(r.heldMs, QUIET_HELD_ESCALATE_MS);
  r = quietHoldStep(require('../test-support/load-ts.cjs')('src/main/stallLadder.ts').quietHoldEscalated(r.rec), 'k', 1000 + 5 * QUIET_HELD_ESCALATE_MS);
  assert.equal(r.escalate, false);
});

test('a changed card set restarts the clock', () => {
  const a = quietHoldStep(undefined, 'k', 0);
  const b = quietHoldStep(a.rec, 'k2', QUIET_HELD_ESCALATE_MS * 2);
  assert.equal(b.first, true);
  assert.equal(b.rec.escalated, false);
});

test('the request body names the cards and the hold time', () => {
  const t = quietHeldBody('Bulbasaur', 'b1', ['c1', 'c2'], 90 * 60_000);
  assert.match(t, /c1, c2/);
  assert.match(t, /90 min/);
});

test('the standup names held-quiet workers', () => {
  assert.match(OPS_STANDUP_MISSION.body, /quiet-holds\.json/);
});
