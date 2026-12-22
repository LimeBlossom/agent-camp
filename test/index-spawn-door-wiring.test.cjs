'use strict';

/**
 * Behaviour of the index.ts wiring that two source-regex tests used to only grep for (card loze4e, from the
 * review of 1894): the spawn door's refused-pool restore and stall watch, and the unityBroker config reads.
 * The production functions run against stubbed scope.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { liftFunctions, liftConstructorArg } = require('../test-support/index-chunks.cjs');

const { agentsToRestoreAfterRefusedSpawn, rosterIdsOf } = loadTs('src/shared/dormantWake.ts');
const { providerEmitsSessionStart } = loadTs('src/main/spawnStall.ts');
const { reportSpawnOutcome, restoreDormancyAfterRefusedSpawn } = loadTs('src/main/spawnWiring.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');

function door({ ptyLive = false, spawnResult = { ok: true }, provider, restorable = ['b'], agent = { dormant: false, archived: false } } = {}) {
  const calls = { setDormancy: [], spawned: [], accepted: [], refused: [], sync: 0, released: 0 };
  const scope = {
    explicitWakeDispatches: new Map(),
    externalRestartQuitting: false,
    poolWakeError: () => null,
    hive: {
      registry: () => ({ godId: 'boss', agents: { b: agent } }),
      inbox: () => [],
      tasks: () => ({}),
      appendLog: () => {},
      setDormancy: (r) => calls.setDormancy.push(r),
      startedSessionOn: () => {},
      agentProvider: provider ? () => provider : undefined
    },
    admitSpawn: () => ({ release: () => { calls.released++; } }),
    restartPending: { state: () => 'none' },
    mailWakesAgent: () => false,
    openCards: () => [],
    tasksOf: () => [],
    spawns: { begin: () => {} },
    heldStarts: new Map(),
    bossSpawnHoldFor: () => null,
    agentSdkWorker: { isActive: () => false },
    refusedGateResult: () => ({ ok: false, error: 'gate' }),
    spawnAgentProcess: async () => spawnResult,
    bootResume: { noteExit: async () => {} },
    control: { sessionStarted: () => {} },
    sessionWork: () => [],
    ptyForAgent: () => ptyLive,
    agentsToRestoreAfterRefusedSpawn,
    rosterIdsOf,
    roster: { read: () => ({ restorable: restorable.map((id) => ({ id })) }) },
    syncDormancyWithRoster: () => { calls.sync++; },
    checkRestartPending: () => {},
    settlePooledSpawn: (_retry, _opts, run) => run(),
    poolWakeRetry: {},
    spawnRefusalReason: (r) => r.error,
    logSpawnRefusal: (id, why) => calls.refused.push([id, why]),
    spawnStallWatch: {
      spawnBegan: () => () => {},
      spawnAccepted: (id) => calls.accepted.push(id),
      spawned: (...a) => calls.spawned.push(a)
    },
    providerEmitsSessionStart,
    reportSpawnOutcome,
    restoreDormancyAfterRefusedSpawn,
    nextOpenCard: () => ({ id: 'card-1' }),
    liveTimings: () => ({})
  };
  const fns = liftFunctions(['spawnAgentCore', 'spawnAgentCoreRaw'], scope);
  return { fns, calls };
}

const pooled = { id: 'pty-b', hive: { id: 'b' }, poolClaimId: 'claim-1' };

test('a refused pooled spawn with no PTY puts the never-started agent back to dormant', async () => {
  const { fns, calls } = door({ spawnResult: { ok: false, error: 'refused late' } });
  await fns.spawnAgentCore(pooled, null);
  assert.deepEqual(calls.setDormancy, [{ dormant: ['b'], archived: [] }]);
  assert.ok(calls.sync >= 1, 'dormancy is re-synced with the roster');
  assert.equal(calls.released, 1);
});

test('a pooled spawn that reached a live PTY, or a non-pooled spawn, leaves dormancy alone', async () => {
  const live = door({ ptyLive: true });
  await live.fns.spawnAgentCore(pooled, null);
  assert.deepEqual(live.calls.setDormancy, []);
  const plain = door({ spawnResult: { ok: false, error: 'x' } });
  await plain.fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
  assert.deepEqual(plain.calls.setDormancy, []);
});

test('the spawn-stall watch arms for a provider whose bridge emits SessionStart', async () => {
  const { fns, calls } = door({ ptyLive: true, provider: 'claude' });
  await fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
  assert.deepEqual(calls.accepted, ['b']);
  assert.equal(calls.spawned.length, 1);
  assert.deepEqual(calls.spawned[0].slice(0, 3), ['b', 'pty-b', 'card-1']);
});

test('the spawn-stall watch does not arm for a provider that never emits SessionStart', async () => {
  const { fns, calls } = door({ ptyLive: true, provider: 'kimi' });
  await fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
  assert.deepEqual(calls.accepted, ['b'], 'the accepted spawn is still recorded');
  assert.deepEqual(calls.spawned, []);
});

test('a refused spawn logs one refusal and arms nothing', async () => {
  const { fns, calls } = door({ ptyLive: true, provider: 'claude', spawnResult: { ok: false, error: 'nope' } });
  await fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
  assert.deepEqual(calls.refused, [['b', 'nope']]);
  assert.deepEqual(calls.spawned, []);
});

test('the unityBroker config reads unityStallMinutes live from readConfig', () => {
  let cfg = { unityStallMinutes: 7 };
  class Stub {}
  const deps = liftConstructorArg('unityBroker', new Proxy({ UnityBroker: Stub, readConfig: () => cfg, unityBrokerConfigDeps }, {
    has: () => true,
    get: (t, k) => (k in t ? t[k] : (k === Symbol.unscopables ? undefined : undefined))
  }));
  assert.equal(deps.stallMinutes(), 7);
  cfg = { unityStallMinutes: 0 };
  assert.equal(deps.stallMinutes(), 0, 'a later config change is read, not captured at construction');
  cfg = {};
  assert.equal(deps.stallMinutes(), undefined, 'unset falls through to the broker default');
});
