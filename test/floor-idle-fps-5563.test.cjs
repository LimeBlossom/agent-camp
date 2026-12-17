'use strict';

// Card 5563: an idle floor still held the renderer near 22% and GPU near 11% at the 30 fps cap.
// When nothing walks, flies or is being touched the floor drops to a calm rate.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const T = () => loadTs('src/renderer/src/scene/office/tickerPause.ts');

test('floorFpsFor: calm floor runs at FLOOR_IDLE_FPS, below the active cap', () => {
  const { floorFpsFor, FLOOR_IDLE_FPS, FLOOR_MAX_FPS } = T();
  assert.ok(FLOOR_IDLE_FPS < FLOOR_MAX_FPS);
  assert.equal(floorFpsFor({ walking: false, envelopes: 0, sinceInputMs: 60000 }), FLOOR_IDLE_FPS);
});

test('floorFpsFor: a walker, an envelope or recent input keeps the full cap', () => {
  const { floorFpsFor, FLOOR_MAX_FPS } = T();
  assert.equal(floorFpsFor({ walking: true, envelopes: 0, sinceInputMs: 60000 }), FLOOR_MAX_FPS);
  assert.equal(floorFpsFor({ walking: false, envelopes: 2, sinceInputMs: 60000 }), FLOOR_MAX_FPS);
  assert.equal(floorFpsFor({ walking: false, envelopes: 0, sinceInputMs: 100 }), FLOOR_MAX_FPS);
});

test('setFloorFps writes only when the rate changes', () => {
  const { setFloorFps } = T();
  const t = { _n: 0, _v: 30, get maxFPS() { return this._v; }, set maxFPS(v) { this._n++; this._v = v; } };
  setFloorFps(t, 10); setFloorFps(t, 10); setFloorFps(t, 30);
  assert.equal(t._n, 2);
});
