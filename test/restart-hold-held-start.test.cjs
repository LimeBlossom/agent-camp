'use strict';

/**
 * camp-restart-hold-review-fixes: the gate in front of spawns.begin, tested by running it
 * (not by counting text in index.ts). A held start is recorded and replayed when the hold
 * lifts; a user hire or manual respawn is never held.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { admitSpawn, HeldStarts } = loadTs('src/main/spawnGate.ts');

const on = { since: '2026-12-05T04:00:00.000Z', by: 'god', kind: 'shutdown', inFlight: [], working: [] };
const todoOnly = [{ id: 'c1', status: 'todo' }];

function rig(state, over = {}) {
  const calls = [];
  const held = new HeldStarts();
  const deps = {
    state: () => state,
    hasMail: () => false,
    cards: () => todoOnly,
    begin: (id) => { calls.push(['begin', id]); return () => calls.push(['release', id]); },
    held,
    bossHold: () => null,
    ...over
  };
  return { calls, held, deps };
}

test('a held start never reaches spawns.begin, and is recorded for replay', () => {
  const { calls, held, deps } = rig(on);
  const opts = { id: 'pty-a', hive: { id: 'a' } };
  const r = admitSpawn(opts, null, deps);
  assert.match(r.error, /shutdown/i);
  assert.deepEqual(calls, []);
  assert.deepEqual(held.take().map((h) => h.opts.id), ['pty-a']);
  assert.deepEqual(held.take(), [], 'taken once');
});

test('a start with no pending restart begins, keyed by the hive id', () => {
  const { calls, deps } = rig(null);
  const r = admitSpawn({ id: 'pty-a', hive: { id: 'a' } }, null, deps);
  assert.equal(r.error, undefined);
  r.release();
  assert.deepEqual(calls, [['begin', 'a'], ['release', 'a']]);
});

test('opts.hive undefined is never held and begins under the pty id', () => {
  const { calls, deps } = rig(on);
  const r = admitSpawn({ id: 'pty-x' }, null, deps);
  assert.equal(r.error, undefined);
  assert.deepEqual(calls, [['begin', 'pty-x']]);
});

test('a user hire or manual respawn is let through while the restart is pending', () => {
  const { calls, held, deps } = rig(on);
  const r = admitSpawn({ id: 'pty-a', hive: { id: 'a' }, userStart: true }, null, deps);
  assert.equal(r.error, undefined);
  assert.deepEqual(calls, [['begin', 'a']]);
  assert.deepEqual(held.take(), []);
});

test('card 2239: a doing card or mail is held too, no new turn starts while pending', () => {
  const a = rig(on, { cards: () => [{ id: 'c', status: 'doing' }] });
  assert.match(admitSpawn({ id: 'p', hive: { id: 'a' } }, null, a.deps).error, /shutdown/i);
  const b = rig(on, { hasMail: () => true });
  assert.match(admitSpawn({ id: 'p', hive: { id: 'a' } }, null, b.deps).error, /shutdown/i);
});

test('the held start is recorded once per agent: the latest opts win', () => {
  const { held, deps } = rig(on);
  admitSpawn({ id: 'p1', hive: { id: 'a' } }, null, deps);
  admitSpawn({ id: 'p2', hive: { id: 'a' } }, null, deps);
  assert.deepEqual(held.take().map((h) => h.opts.id), ['p2']);
});

test('a held start whose window died replays with no owner', () => {
  const { held, deps } = rig(on);
  const dead = { isDestroyed: () => true };
  const live = { isDestroyed: () => false };
  admitSpawn({ id: 'p1', hive: { id: 'a' } }, dead, deps);
  admitSpawn({ id: 'p2', hive: { id: 'b' } }, live, deps);
  const owners = Object.fromEntries(held.take((w) => !w.isDestroyed()).map((h) => [h.opts.id, h.owner]));
  assert.equal(owners.p1, null);
  assert.equal(owners.p2, live);
});
