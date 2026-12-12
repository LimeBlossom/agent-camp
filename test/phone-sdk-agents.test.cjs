'use strict';

/**
 * camp-phone-shows-sdk-agents: an Agent SDK (headless) worker is on the phone's agent list, not only
 * in `dormant`. Its status comes from the same helpers the desktop floor uses (sdkAgentView /
 * sdkCardStatus): working while a headless wake runs, waiting when stalled, idle otherwise.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { phoneSnapshot } = loadTs('src/main/phone.ts');

const SQUIRTLE = 'squirtle-mx8ikxoy';
const NOW = Date.parse('2026-12-05T01:00:00Z');
const roster = {
  agents: [],
  restorableAgents: [{ id: SQUIRTLE, name: 'Squirtle', character: 'squirtle', recentAssistantText: 'hi' }]
};

function snap(state, sdk) {
  return phoneSnapshot({
    token: () => 't', state: () => state, tasks: () => ({ tasks: [] }), patchTask: () => false,
    sendToGod: () => {}, enqueue: () => false, sdk: () => sdk
  }, 'build');
}

const running = (over = {}) => ({ enrolled: [SQUIRTLE], wakes: { [SQUIRTLE]: { running: true, lastStreamAt: NOW, queuedMessageIds: [], stalled: false, ...over } } });
const idle = { enrolled: [SQUIRTLE], wakes: {} };

test('an SDK worker with a running headless wake is on the agent list as working, with its action', () => {
  const s = snap(roster, running());
  const a = s.agents.find((x) => x.id === SQUIRTLE);
  assert.ok(a, 'Squirtle is in agents');
  assert.equal(a.status, 'working');
  assert.equal(a.action, 'headless wake running');
  assert.equal(a.headless, true);
  assert.equal(s.dormant.some((x) => x.id === SQUIRTLE), false, 'not also listed as dormant');
});

test('an SDK worker with no wake running is on the agent list as idle, never only in dormant', () => {
  const s = snap(roster, idle);
  const a = s.agents.find((x) => x.id === SQUIRTLE);
  assert.ok(a, 'Squirtle is in agents');
  assert.equal(a.status, 'idle');
  assert.equal(a.action, '');
  assert.equal(a.headless, true);
  assert.equal(s.dormant.some((x) => x.id === SQUIRTLE), false);
});

test('a stalled headless wake shows as waiting, matching the desktop floor', () => {
  const s = snap(roster, running({ stalled: true }));
  const a = s.agents.find((x) => x.id === SQUIRTLE);
  assert.equal(a.status, 'waiting');
  assert.equal(a.action, 'headless wake STALLED');
});

test('an agent that is not enrolled for the SDK stays in dormant, as before', () => {
  const state = { agents: [], restorableAgents: [{ id: 'bulbasaur-x', name: 'Bulbasaur' }] };
  const s = snap(state, { enrolled: [SQUIRTLE], wakes: {} });
  assert.equal(s.agents.some((x) => x.id === 'bulbasaur-x'), false);
  assert.deepEqual(s.dormant.map((x) => x.id), ['bulbasaur-x']);
});

test('a PTY agent is unchanged and carries no headless flag', () => {
  const state = { agents: [{ id: 'pk-1', name: 'Pikachu', status: 'working' }], restorableAgents: [] };
  const s = snap(state, { enrolled: [], wakes: {} });
  const a = s.agents.find((x) => x.id === 'pk-1');
  assert.equal(a.status, 'working');
  assert.equal(a.headless, undefined);
});
