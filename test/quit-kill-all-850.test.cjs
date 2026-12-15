'use strict';

// Card task-20261214163551-850: kill all must not leave the dialog stuck. A hung teardown is cut off by a hard exit
// watchdog, a second confirm quits at once, and the busy dialog offers a force-quit control.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { createQuitWatchdog, QUIT_HARD_EXIT_MS } = loadTs('src/main/quitWatchdog.ts');
const { createCloseDrain } = loadTs('src/main/closeDrain.ts');

test('a teardown that hangs still exits within the bound, once', () => {
  assert.ok(QUIT_HARD_EXIT_MS <= 15_000);
  const timers = [];
  const exits = [];
  const wd = createQuitWatchdog({ exit: (c) => exits.push(c), setTimer: (fn, ms) => { timers.push({ fn, ms }); return {}; } });
  assert.equal(wd.arm(), true);
  assert.equal(wd.arm(), false);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms <= QUIT_HARD_EXIT_MS);
  timers[0].fn();
  assert.deepEqual(exits, [0]);
});

test('second confirm during a stuck drain quits at once', async () => {
  const quits = [];
  const holds = new Set();
  const drain = createCloseDrain({
    hive: { gateDrainHolds: holds, holdGateDrain: (o) => holds.add(o), releaseGateDrain: (o) => holds.delete(o) },
    drain: () => new Promise(() => {}),
    quit: (via) => quits.push(via),
    setQuitting: () => {}
  });
  void drain.confirm();
  assert.deepEqual(quits, []);
  assert.deepEqual(await drain.confirm(), { ok: true });
  assert.deepEqual(quits, ['close-now']);
});

test('quit dialog keeps force quit and cancel enabled while killing', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/QuitWarningModal.tsx'), 'utf8');
  assert.match(src, /onClick=\{busy \? forceQuit : confirm\}/);
  assert.match(src, /onClick=\{forceQuit\}/);
  assert.doesNotMatch(src, /onClick=\{onCancel\} disabled=\{busy\}/);
});
