'use strict';

// Lime 2026-12-05: "I still don't see squirtle walking around the camp." A headless Agent SDK
// worker has no PTY, so it was never drawn. The floor now draws every non-archived, non-Boss SDK
// agent: working while its headless wake runs, idle otherwise.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { floorAgentsOf, setFloorSdkState, subscribeFloorSdk } = loadTs('src/renderer/src/scene/office/floorAgents.ts');

const agent = (id, extra = {}) => ({ id, name: id, status: 'idle', action: 'dormant', lastPrompt: undefined, ...extra });
const running = { running: true, lastStreamAt: 1, queuedMessageIds: [], stalled: false, wake: 'todo', cardId: 'c1', turns: 3, current: { label: 'Bash: node --test', at: 5 } };
const snap = (wakes = {}) => ({ enrolled: ['squirtle'], wakes });

test('an SDK agent with no PTY is drawn working while its headless wake runs, with the live step as its action', () => {
  const out = floorAgentsOf({ agents: [agent('bulba', { ptyId: 'p' })], restorableAgents: [agent('squirtle')] }, false, snap({ squirtle: running }));
  assert.deepEqual(out.map((a) => a.id), ['bulba', 'squirtle']);
  const s = out[1];
  assert.equal(s.status, 'working');
  assert.match(s.action, /Bash: node --test/);
  assert.equal(s.ptyId, undefined);
});

test('an idle SDK agent is still drawn, idle, with no stale activity', () => {
  const out = floorAgentsOf({ agents: [], restorableAgents: [agent('squirtle', { action: 'old', lastPrompt: 'x' })] }, false, snap());
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'idle');
  assert.equal(out[0].action, '');
  assert.equal(out[0].lastPrompt, undefined);
});

test('a stalled wake is drawn waiting, not working', () => {
  const out = floorAgentsOf({ agents: [], restorableAgents: [agent('squirtle')] }, false, snap({ squirtle: { ...running, stalled: true } }));
  assert.equal(out[0].status, 'waiting');
});

test('a dormant PTY agent, the Boss, the assistant, an archived agent and a duplicate stay absent', () => {
  const sdk = { enrolled: ['squirtle', 'boss', 'prep', 'old', 'bulba'], wakes: {} };
  const restorableAgents = [agent('sleeper'), agent('boss', { isGod: true }), agent('prep', { isAssistant: true }), agent('old', { archived: true }), agent('bulba'), agent('squirtle')];
  const out = floorAgentsOf({ agents: [agent('bulba', { ptyId: 'p' })], restorableAgents, archivedAgents: [agent('old')] }, false, sdk);
  assert.deepEqual(out.map((a) => a.id), ['bulba', 'squirtle']);
});

test('a live SDK agent running a wake is drawn working whatever its hook status says', () => {
  const out = floorAgentsOf({ agents: [agent('squirtle', { status: 'idle' })], restorableAgents: [] }, false, snap({ squirtle: running }));
  assert.equal(out[0].status, 'working');
});

test('the desktop mirror and a missing snapshot add nothing', () => {
  assert.deepEqual(floorAgentsOf({ agents: [], restorableAgents: [agent('squirtle')] }, true, snap({ squirtle: running })), []);
  assert.deepEqual(floorAgentsOf({ agents: [], restorableAgents: [agent('squirtle')] }, false, null), []);
});

test('setFloorSdkState feeds the default snapshot', () => {
  setFloorSdkState(snap({ squirtle: running }));
  assert.equal(floorAgentsOf({ agents: [], restorableAgents: [agent('squirtle')] }).length, 1);
  setFloorSdkState(null);
  assert.equal(floorAgentsOf({ agents: [], restorableAgents: [agent('squirtle')] }).length, 0);
});

test('a snapshot update notifies the floor subscription, once per change, and stops after unsubscribe', () => {
  setFloorSdkState(null);
  let calls = 0;
  const redraw = () => { calls += 1; };
  const off = subscribeFloorSdk(redraw);
  const first = snap({ squirtle: running });
  setFloorSdkState(first);
  assert.equal(calls, 1);
  setFloorSdkState(first);
  assert.equal(calls, 1);
  // The redraw callback reads the new snapshot through the same path syncAgents uses.
  const store = { agents: [], restorableAgents: [agent('squirtle')] };
  assert.equal(floorAgentsOf(store)[0].status, 'working');
  setFloorSdkState(snap());
  assert.equal(calls, 2);
  assert.equal(floorAgentsOf(store)[0].status, 'idle');
  off();
  setFloorSdkState(null);
  assert.equal(calls, 2);
});

test('a live SDK agent with an active wake gets its current step as its action', () => {
  const out = floorAgentsOf({ agents: [agent('squirtle', { status: 'working', action: 'hook text' })], restorableAgents: [] }, false, snap({ squirtle: running }));
  assert.equal(out[0].status, 'working');
  assert.equal(out[0].action, 'Bash: node --test');
});

test('floorAgentsOf is memoized per snapshot and agents identity', () => {
  const store = { agents: [agent('squirtle', { status: 'idle' })], restorableAgents: [agent('x')] };
  const s1 = snap({ squirtle: running });
  const a = floorAgentsOf(store, false, s1);
  assert.equal(floorAgentsOf(store, false, s1), a);
  assert.equal(floorAgentsOf({ ...store }, false, s1), a);
  assert.notEqual(floorAgentsOf(store, false, snap({ squirtle: running })), a);
  assert.notEqual(floorAgentsOf({ ...store, agents: [...store.agents] }, false, s1), a);
});
