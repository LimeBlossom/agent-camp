'use strict';

// Card 2281: the GPU process sat at 73-94% with Camp idle. The Pixi floor ticker ran at the
// display rate (60-144 fps) with no cap, rendering every frame at resolution >= 2. Both Pixi
// scenes now cap their ticker.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

test('capFloorTicker caps a ticker at FLOOR_MAX_FPS, at most 30 fps', () => {
  const { capFloorTicker, FLOOR_MAX_FPS } = loadTs('src/renderer/src/scene/office/tickerPause.ts');
  assert.ok(FLOOR_MAX_FPS > 0 && FLOOR_MAX_FPS <= 30, String(FLOOR_MAX_FPS));
  const ticker = { maxFPS: 0, minFPS: 10 };
  capFloorTicker(ticker);
  assert.equal(ticker.maxFPS, FLOOR_MAX_FPS);
});

test('createTickerPauseGate caps maxFPS whenever a Pixi ticker attaches, paused or running', () => {
  const { createTickerPauseGate, FLOOR_MAX_FPS } = loadTs('src/renderer/src/scene/office/tickerPause.ts');
  const gate = createTickerPauseGate();
  let running = true;
  const tickerA = { maxFPS: 0, start() { running = true; }, stop() { running = false; } };
  gate.attach(tickerA);
  assert.equal(tickerA.maxFPS, FLOOR_MAX_FPS);
  assert.equal(running, true);

  gate.setPaused(true);
  assert.equal(running, false);

  // Scene rebuild attaches a fresh ticker while paused: it must still receive the FPS cap and stay stopped.
  const tickerB = { maxFPS: 144, start() { running = true; }, stop() { running = false; } };
  gate.attach(tickerB);
  assert.equal(tickerB.maxFPS, FLOOR_MAX_FPS);
  assert.equal(running, false);
});
