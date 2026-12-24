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
const { LaunchPacer } = loadTs('src/main/launchPacer.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');

function door({ ptyLive = false, spawnResult = { ok: true }, provider, restorable = ['b'], agent = { dormant: false, archived: false }, extra = {} } = {}) {
  const calls = { setDormancy: [], spawned: [], accepted: [], refused: [], sync: 0, released: 0 };
  const scope = {
    explicitWakeDispatches: new Map(),
    externalRestartQuitting: false,
    SDK_AGENT_SPAWN_REFUSAL: 'sdk-agent-refusal',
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
      spawnsInFlight: () => 1,
      spawnAccepted: (id) => calls.accepted.push(id),
      spawned: (...a) => calls.spawned.push(a)
    },
    providerEmitsSessionStart,
    reportSpawnOutcome,
    restoreDormancyAfterRefusedSpawn,
    nextOpenCard: () => ({ id: 'card-1' }),
    liveTimings: () => ({})
  };
  const { enabled, ...stubs } = extra;
  Object.assign(scope, stubs);
  if (enabled) scope.hive.enabled = enabled;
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

test('a spawn that reached a live PTY leaves dormancy alone', async () => {
  const live = door({ ptyLive: true });
  await live.fns.spawnAgentCore(pooled, null);
  assert.deepEqual(live.calls.setDormancy, []);
  await live.fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
  assert.deepEqual(live.calls.setDormancy, []);
});

// Live 2026-12-23: a refused launch left a worker dormant:false with no PTY, which neither the pool nor the
// wake loop looks at, with cards ready.
test('a refused non-pooled spawn with no PTY puts the agent back to dormant too', async () => {
  const { fns, calls } = door({ spawnResult: { ok: false, error: 'refused late' } });
  await fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
  assert.deepEqual(calls.setDormancy, [{ dormant: ['b'], archived: [] }]);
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
  const deps = liftConstructorArg('unityBroker', new Proxy({ UnityBroker: Stub, readConfig: () => cfg, unityBrokerConfigDeps, assetDeps: {} }, {
    has: () => true,
    get: (t, k) => (k in t ? t[k] : (k === Symbol.unscopables ? undefined : undefined))
  }));
  assert.equal(deps.stallMinutes(), 7);
  cfg = { unityStallMinutes: 0 };
  assert.equal(deps.stallMinutes(), 0, 'a later config change is read, not captured at construction');
  cfg = {};
  assert.equal(deps.stallMinutes(), undefined, 'unset falls through to the broker default');
});

/** The real pacer with one slot, taken by `first` until `free()`; `nextStarts()` says whether the slot is free again. */
function onePacer() {
  const sessions = new Map();
  const ticks = [];
  const launchPacer = new LaunchPacer({ now: () => 1000, sessionRef: (id) => sessions.get(id), toolsUpSince: () => false, schedule: (fn) => ticks.push(fn), log: () => {}, slots: 1 });
  const flush = () => new Promise((r) => setImmediate(r));
  void launchPacer.run('first', 'pty-first', async () => { sessions.set('pty-first', {}); return { ok: true }; });
  return {
    sessions, launchPacer, flush,
    free: async () => { sessions.delete('pty-first'); for (const fn of ticks.splice(0)) fn(); await flush(); },
    nextStarts: async () => { let started = false; void launchPacer.run('next', 'pty-next', async () => { started = true; return { ok: true }; }); await flush(); return started; }
  };
}
function pacedDoor(pacer, spawnAgentProcess, extra = {}) {
  return door({ provider: 'claude', extra: { enabled: () => true, isClaudeProvider: (p) => p === 'claude', launchPacer: pacer.launchPacer, spawnAgentProcess, ...extra } }).fns;
}

test('the spawn door waits for a launch slot before the process starts, and a refused spawn frees it', async () => {
  for (const ok of [true, false]) {
    const pacer = onePacer();
    let ran = 0;
    const fns = pacedDoor(pacer, async () => { ran++; if (ok) pacer.sessions.set('pty-b', {}); return ok ? { ok: true } : { ok: false, error: 'x' }; });
    const done = fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
    await pacer.flush();
    assert.equal(ran, 0, 'the slot is taken');
    await pacer.free();
    assert.equal((await done).ok, ok);
    assert.equal(ran, 1);
    assert.equal(await pacer.nextStarts(), !ok);
  }
});

test('a pooled wake that goes stale while queued for a launch slot is not started', async () => {
  const pacer = onePacer();
  let queued = false;
  let ran = 0;
  const fns = pacedDoor(pacer, async () => { ran++; return { ok: true }; }, { poolWakeError: () => (queued ? { reason: 'no longer ready', code: 'other' } : undefined) });
  const done = fns.spawnAgentCore(pooled, null);
  await pacer.flush();
  queued = true;
  await pacer.free();
  const res = await done;
  assert.deepEqual([res.ok, res.error, res.refusalCode, ran], [false, 'no longer ready', 'other', 0]);
  assert.equal(await pacer.nextStarts(), true);
});

test('a launch cancelled while queued for a slot is not started', async () => {
  const pacer = onePacer();
  let ran = 0;
  const fns = pacedDoor(pacer, async () => { ran++; return { ok: true }; });
  const done = fns.spawnAgentCore({ id: 'pty-b', hive: { id: 'b' } }, null);
  await pacer.flush();
  assert.equal(pacer.launchPacer.cancel('pty-b'), true);
  const res = await done;
  assert.equal(res.ok, false);
  assert.match(res.error, /cancelled/);
  await pacer.free();
  assert.equal(ran, 0);
  assert.equal(await pacer.nextStarts(), true);
});

test('a spawn that rejects frees its launch slot', async () => {
  const pacer = onePacer();
  const fns = pacedDoor(pacer, async () => { throw new Error('boot resume failed'); });
  const done = assert.rejects(fns.spawnAgentCore(pooled, null), /boot resume failed/);
  await pacer.flush();
  await pacer.free();
  await done;
  assert.equal(await pacer.nextStarts(), true);
});
