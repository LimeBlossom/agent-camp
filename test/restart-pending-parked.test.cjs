'use strict';

/**
 * camp-restart-idle-deadlock: while a restart is pending, a live agent with only todo or
 * blocked cards that has gone quiet is parked, not working. Its session ends (dormant) so
 * the floor can go idle, and the status names why each remaining agent still blocks.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { floorWork, floorIdle, PARKED_QUIET_MS } = loadTs('src/main/restartPending.ts');
const { restartPendingStatus } = loadTs('src/shared/restartPendingStatus.ts');
const { TodoNudger } = loadTs('src/main/todoNudge.ts');

const card = (id, status, assignee) => ({ id, status, assignee });
const base = { bossId: 'chief', agents: { bulba: {}, charm: {}, chief: {} }, inToolCall: [], maintenance: [] };

test('a quiet live agent holding only todo cards is parked, not working', () => {
  const work = floorWork({
    ...base,
    live: [{ agentId: 'bulba', idle: false, quietMs: PARKED_QUIET_MS }, { agentId: 'charm', idle: false, quietMs: PARKED_QUIET_MS }],
    tasks: [card('t1', 'todo', 'bulba'), card('t2', 'todo', 'charm'), card('b1', 'blocked', 'charm')]
  });
  assert.deepEqual(work.working, []);
  assert.deepEqual(work.parked, ['bulba', 'charm']);
  assert.equal(floorIdle(work), true);
});

test('a recently active agent is mid-turn and still works; a quiet one holding a doing card is parked (card 2239)', () => {
  const work = floorWork({
    ...base,
    live: [{ agentId: 'bulba', idle: false, quietMs: PARKED_QUIET_MS - 1 }, { agentId: 'charm', idle: false, quietMs: PARKED_QUIET_MS * 5 }],
    tasks: [card('d1', 'doing', 'charm')]
  });
  assert.deepEqual(work.working.map((w) => w.agentId), ['bulba']);
  assert.deepEqual(work.parked, ['charm']);
});

test('an open tool call keeps a quiet agent working', () => {
  const work = floorWork({
    ...base, inToolCall: [{ agentId: 'bulba' }],
    live: [{ agentId: 'bulba', idle: false, quietMs: PARKED_QUIET_MS * 5 }], tasks: []
  });
  assert.deepEqual(work.parked, []);
  assert.deepEqual(work.inToolCall, ['bulba']);
});

test('without a quiet reading nothing changes: a non-idle live agent works', () => {
  const work = floorWork({ ...base, live: [{ agentId: 'bulba', idle: false }], tasks: [] });
  assert.deepEqual(work.working.map((w) => w.agentId), ['bulba']);
});

test('the status names why each agent blocks the restart', () => {
  const text = restartPendingStatus({
    working: [{ agentId: 'charm', cards: ['d1'], why: 'doing card' }, { agentId: 'bulba', cards: [], why: 'mid-turn' }]
  });
  assert.match(text, /charm \(d1\)/);
  assert.match(text, /doing card/);
  assert.match(text, /bulba[^,]*mid-turn/);
});

test('floorWork gives each working agent its reason', () => {
  const work = floorWork({
    ...base,
    live: [{ agentId: 'bulba', idle: false, quietMs: 0 }],
    tasks: [card('d1', 'doing', 'charm')]
  });
  assert.equal(work.working.find((w) => w.agentId === 'bulba').why, 'mid-turn');
  assert.equal(work.working.find((w) => w.agentId === 'charm'), undefined, 'a doing card holds nothing (card 2239)');
});

test('TodoNudger reports how long an agent has been quiet', () => {
  const n = new TodoNudger({ readTasks: () => [], hasLiveSession: () => true, nudge: () => {}, scheduler: { set: () => 0, clear: () => {} } });
  assert.equal(n.quietMs('nobody', 1000), null);
  n.noteWork('a', 1000);
  assert.equal(n.quietMs('a', 4000), 3000);
});

test('main ends parked sessions dormant while the switch is on', () => {
  const src = indexSource();
  const at = src.indexOf('function currentFloorWork');
  const body = src.slice(at, src.indexOf('const RESTART_PENDING_CHECK_MS', at));
  assert.match(body, /quietMs/);
  const park = src.slice(src.indexOf('function parkQuietSessions'), src.indexOf('const RESTART_PENDING_CHECK_MS'));
  assert.match(park, /teardownPty\(\w+, \{ dormant: true, [^}]*\}\)/);
  assert.match(park, /restart-pending-parked/);
});
