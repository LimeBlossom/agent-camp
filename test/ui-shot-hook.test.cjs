'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { installUiShotHook } = loadTs('src/renderer/src/uiShotHook.ts');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function fakeStore() {
  const calls = [];
  return {
    calls,
    setState: (p) => { calls.push(['set', Object.keys(p).sort(), p.queueHolds]); },
    getState: () => ({
      queueHolds: {},
      agents: [{ id: 'a1' }],
      updateAgent: (id, patch) => calls.push(['agent', id, patch]),
      setQueueHold: () => {},
      enqueueMessage: (id, text) => calls.push(['enqueue', id, text])
    })
  };
}

test('the capture hook is absent unless the preload flag is set, so it cannot leak into a normal run', () => {
  const win = {};
  assert.equal(installUiShotHook(win, false, fakeStore()), false);
  assert.equal('__campUiShot' in win, false);
});

test('the flag is exactly CAMP_UI_SHOT_CHILD=1 in the preload and is the only gate main.tsx passes', () => {
  assert.match(read('src/preload/index.ts'), /uiShotChild: process\.env\.CAMP_UI_SHOT_CHILD === '1'/);
  assert.match(read('src/renderer/src/main.tsx'), /installUiShotHook\(window, window\.cth\.uiShotChild === true, useStore\)/);
});

test('releaseHold drops the pin and puts the real setter back', () => {
  const win = {};
  const store = fakeStore();
  installUiShotHook(win, true, store);
  win.__campUiShot.releaseHold('a1');
  const last = store.calls[store.calls.length - 1];
  assert.deepEqual(last, ['set', ['queueHolds', 'setQueueHold'], {}]);
});

test('when enabled the hook detaches the terminal, pins the hold and queues a message, nothing else', () => {
  const win = {};
  const store = fakeStore();
  assert.equal(installUiShotHook(win, true, store), true);
  assert.deepEqual(win.__campUiShot.agentIds(), ['a1']);
  win.__campUiShot.holdQueue('a1', 'hi', 'turn');
  assert.deepEqual(store.calls, [['agent', 'a1', { ptyId: 'ui-shot-unpooled-pty' }], ['set', ['queueHolds', 'setQueueHold'], { a1: 'turn' }], ['enqueue', 'a1', 'hi']]);
});
