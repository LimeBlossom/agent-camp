'use strict';

/**
 * Live 2026-12-05 (Bulbasaur, claim 1879): a pooled spawn registered the agent (dormant:false), then the
 * late pool-wake recheck refused it. planDormancy leaves a non-dormant, non-live agent alone ("mid-spawn"),
 * so the agent stayed marked live with a claimed card and nothing re-woke it. A refused pooled spawn must
 * put the never-started agent back to dormant.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { agentsToRestoreAfterRefusedSpawn } = loadTs('src/shared/dormantWake.ts');
const { restoreDormancyAfterRefusedSpawn, reportSpawnOutcome } = loadTs('src/main/spawnWiring.ts');
const agent = (extra = {}) => ({ dormant: false, archived: false, ...extra });

test('a registered agent with no PTY after a refused pooled spawn goes back to dormant', () => {
  assert.deepEqual(agentsToRestoreAfterRefusedSpawn('b', agent(), { live: false, restorable: true }), { dormant: ['b'], archived: [] });
});

test('nothing changes for a live, already dormant, archived, god or unrostered agent', () => {
  const none = { dormant: [], archived: [] };
  assert.deepEqual(agentsToRestoreAfterRefusedSpawn('b', agent(), { live: true, restorable: true }), none);
  assert.deepEqual(agentsToRestoreAfterRefusedSpawn('b', agent({ dormant: true }), { live: false, restorable: true }), none);
  assert.deepEqual(agentsToRestoreAfterRefusedSpawn('b', agent({ archived: true }), { live: false, restorable: true }), none);
  assert.deepEqual(agentsToRestoreAfterRefusedSpawn('b', agent({ isGod: true }), { live: false, restorable: true }), none);
  assert.deepEqual(agentsToRestoreAfterRefusedSpawn('b', agent(), { live: false, restorable: false }), none);
  assert.deepEqual(agentsToRestoreAfterRefusedSpawn('b', undefined, { live: false, restorable: true }), none);
});

// The index.ts spawn door calls these two wirings; they hold the logic, so the tests drive that logic directly.

const POOLED = { pooled: true, id: 'b', hasPty: false, agent: agent(), restorable: [{ id: 'b' }] };

test('the spawn door restores dormancy for a refused pooled spawn with no PTY', () => {
  const calls = [];
  restoreDormancyAfterRefusedSpawn({ ...POOLED, setDormancy: (r) => calls.push(r) });
  assert.deepEqual(calls, [{ dormant: ['b'], archived: [] }]);
});

test('the spawn door restores dormancy for a refused spawn that was not pooled', () => {
  const calls = [];
  restoreDormancyAfterRefusedSpawn({ ...POOLED, pooled: false, setDormancy: (r) => calls.push(r) });
  assert.deepEqual(calls, [{ dormant: ['b'], archived: [] }]);
});

test('the spawn door leaves dormancy alone when a PTY came up or the agent is not restorable', () => {
  const calls = [];
  const setDormancy = (r) => calls.push(r);
  restoreDormancyAfterRefusedSpawn({ ...POOLED, hasPty: true, setDormancy });
  restoreDormancyAfterRefusedSpawn({ ...POOLED, restorable: [{ id: 'other' }], setDormancy });
  restoreDormancyAfterRefusedSpawn({ ...POOLED, restorable: undefined, setDormancy });
  assert.deepEqual(calls, []);
});

test('the spawn door records the stall watch outcome: a refusal, a PTY-backed SessionStart provider, or nothing', () => {
  const seen = [];
  const watch = {
    refusedSpawn: (id, error) => seen.push(['refused', id, error]),
    spawnAccepted: (id) => seen.push(['accepted', id]),
    spawned: (id, agentId, cardId, ms) => seen.push(['spawned', id, agentId, cardId, ms])
  };
  const base = { id: 'b', agentSpawnId: 'spawn-1', cardId: () => 'card-9', spawnStallMs: () => 1000 };
  reportSpawnOutcome(watch, { ...base, ok: false, error: 'busy', hasPty: false, provider: 'claude' });
  reportSpawnOutcome(watch, { ...base, ok: true, hasPty: true, provider: 'claude' });
  reportSpawnOutcome(watch, { ...base, ok: true, hasPty: true, provider: 'antigravity' });
  reportSpawnOutcome(watch, { ...base, ok: true, hasPty: false, provider: 'claude' });
  assert.deepEqual(seen, [
    ['refused', 'b', 'busy'],
    ['accepted', 'b'],
    ['spawned', 'b', 'spawn-1', 'card-9', 1000],
    ['accepted', 'b']
  ]);
});

test('the accepted spawn path never reports a refusal, so a refusal is logged once at the top of the spawn door', () => {
  const seen = [];
  const watch = {
    refusedSpawn: (id, error) => seen.push(['refused', id, error]),
    spawnAccepted: (id) => seen.push(['accepted', id]),
    spawned: (id) => seen.push(['spawned', id])
  };
  const base = { id: 'b', agentSpawnId: 'spawn-1', cardId: () => 'card-9', spawnStallMs: () => 1000 };
  reportSpawnOutcome(watch, { ...base, ok: true, hasPty: true, provider: 'claude' });
  reportSpawnOutcome(watch, { ...base, ok: true, hasPty: true, provider: 'antigravity' });
  assert.equal(seen.some((e) => e[0] === 'refused'), false);
  assert.deepEqual(seen.filter((e) => e[0] === 'accepted').length, 2);
});

test('the spawn-stall watchdog arms only for providers whose hook bridge emits SessionStart', () => {
  const { providerEmitsSessionStart } = loadTs('src/main/spawnStall.ts');
  for (const p of ['claude', 'codex', 'gemini', 'grok']) assert.equal(providerEmitsSessionStart(p), true, p);
  for (const p of ['antigravity', 'kimi', 'qwen', 'opencode', 'crush', 'pi', 'copilot', 'cursor', 'custom']) assert.equal(providerEmitsSessionStart(p), false, p);
});
