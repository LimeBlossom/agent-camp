'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { BossRespawnWatch, bossSessionMissing } = loadTs('src/main/bossRespawn.ts');

const GRACE = 60_000;
const T0 = 1_000_000;
const dead = { hasBoss: true, ptyLive: false, spawning: false, sdkRunning: false, sdkFallback: false };

test('a Boss with no session is asked back after the grace, then once per grace', () => {
  const w = new BossRespawnWatch(GRACE);
  assert.equal(w.due(dead, T0), false);
  assert.equal(w.due(dead, T0 + GRACE - 1), false);
  assert.equal(w.due(dead, T0 + GRACE), true);
  assert.equal(w.due(dead, T0 + GRACE + 8_000), false);
  assert.equal(w.due(dead, T0 + 2 * GRACE), true);
  assert.equal(w.missingForMs(T0 + 2 * GRACE), 2 * GRACE);
});

test('a live, spawning, SDK-run or SDK-fallback Boss is never respawned', () => {
  for (const k of ['ptyLive', 'spawning', 'sdkRunning', 'sdkFallback']) {
    assert.equal(bossSessionMissing({ ...dead, [k]: true }), false, k);
    const w = new BossRespawnWatch(GRACE);
    assert.equal(w.due({ ...dead, [k]: true }, T0), false, k);
    assert.equal(w.due({ ...dead, [k]: true }, T0 + 10 * GRACE), false, k);
  }
  assert.equal(bossSessionMissing({ ...dead, hasBoss: false }), false);
});

test('a session coming back restarts the grace', () => {
  const w = new BossRespawnWatch(GRACE);
  w.due(dead, T0);
  assert.equal(w.due({ ...dead, ptyLive: true }, T0 + GRACE / 2), false);
  assert.equal(w.due(dead, T0 + GRACE), false);
  assert.equal(w.due(dead, T0 + 2 * GRACE - 1), false);
  assert.equal(w.due(dead, T0 + 2 * GRACE), true);
});
