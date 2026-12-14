'use strict';

// Dec 13: the primary window's renderer hung before its first load finished. The page sat
// "loading" for 4 hours, so nothing woke a worker (spawns come from the renderer) and
// neither render-process-gone nor unresponsive ever fired. Main must notice a load that
// never finishes, log it, and kill the renderer so the crash path reloads the window.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');

const { attachRendererRecovery } = loadTs('src/main/rendererRecovery.ts');

function harness() {
  const win = new EventEmitter();
  const wc = new EventEmitter();
  const state = { loading: true, crashes: 0, reloads: 0, timers: [], logs: [] };
  wc.isDestroyed = () => false;
  wc.isLoadingMainFrame = () => state.loading;
  wc.forcefullyCrashRenderer = () => {
    state.crashes += 1;
    wc.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 });
  };
  win.webContents = wc;
  win.isDestroyed = () => false;
  const opts = {
    reload: () => { state.reloads += 1; },
    log: (e) => state.logs.push(e),
    loadTimeoutMs: 1000,
    setTimer: (fn, ms) => { const t = { fn, ms, live: true }; state.timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.live = false; }
  };
  const fire = () => {
    const live = state.timers.filter((t) => t.live);
    for (const t of live) { t.live = false; t.fn(); }
    return live.length;
  };
  return { win, wc, state, opts, fire };
}

test('a first load that never finishes kills the renderer and reloads the window', () => {
  const h = harness();
  attachRendererRecovery(h.win, h.opts);
  assert.equal(h.fire(), 1, 'a load watchdog is armed when recovery attaches');
  assert.equal(h.state.crashes, 1);
  assert.equal(h.state.reloads, 1);
  assert.ok(h.state.logs.some((e) => e.kind === 'renderer-load-stalled'), JSON.stringify(h.state.logs));
});

test('a load that finishes disarms the watchdog', () => {
  const h = harness();
  attachRendererRecovery(h.win, h.opts);
  h.state.loading = false;
  h.wc.emit('did-finish-load');
  h.fire();
  assert.equal(h.state.crashes, 0);
  assert.equal(h.state.reloads, 0);
});

test('the reload after a stalled load is watched too', () => {
  const h = harness();
  attachRendererRecovery(h.win, h.opts);
  h.fire();
  assert.equal(h.fire(), 1, 'the reload arms a fresh watchdog');
  assert.equal(h.state.crashes, 2);
});
