'use strict';

/**
 * Card 2293: a headless SDK wake in flight holds the shutdown-when-idle switch, and the shutdown fires when it ends.
 * The SDK agent has no PTY, so only withRunningSdkWakes puts it in the live set.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { RestartPending, floorWork, withRunningSdkWakes } = loadTs('src/main/restartPending.ts');

const base = { bossId: 'chief', agents: { sdk: {}, pty: {}, chief: {} }, inToolCall: [], maintenance: [], tasks: [] };

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-wake-hold-'));
  t.after(() => rmTree(root));
  const fired = [];
  const sw = new RestartPending({
    root: () => root, fire: (by) => { fired.push(by); return { ok: true }; }, released: () => {}, mailBoss: () => {}, log: () => {},
    now: () => new Date('2026-12-07T16:00:00Z'), timer: () => () => {}
  });
  return { sw, fired };
}

// The scheduler's running set, as currentFloorWork reads it.
const workFor = (running, ptyLive = []) => floorWork({ ...base, live: withRunningSdkWakes(ptyLive, Object.keys(base.agents), (id) => running.has(id)) });

test('a pending restart waits while an SDK wake is in flight and fires when the wake ends', (t) => {
  const h = harness(t);
  const running = new Set(['sdk']);
  const work = workFor(running);
  assert.deepEqual(work.working.map((w) => [w.agentId, w.why]), [['sdk', 'mid-turn']]);
  h.sw.set('chief', [], work, 'shutdown');
  assert.deepEqual(h.fired, [], 'held while the wake runs');
  h.sw.check(workFor(running));
  assert.deepEqual(h.fired, [], 'still held on a later check');
  running.delete('sdk');
  h.sw.check(workFor(running));
  assert.deepEqual(h.fired, ['chief'], 'fires once the wake has ended');
});

test('an agent already live through a PTY keeps its own entry', () => {
  const live = withRunningSdkWakes([{ agentId: 'pty', idle: true }], ['pty', 'sdk'], () => true);
  assert.deepEqual(live.map((l) => [l.agentId, l.idle]), [['pty', true], ['sdk', false]]);
});

test('an SDK agent not running adds nothing', () => {
  assert.deepEqual(withRunningSdkWakes([], ['sdk'], () => false), []);
});
