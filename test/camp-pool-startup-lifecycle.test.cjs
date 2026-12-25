'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { existsSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');

let PoolStartupLifecycle;
try {
  ({ PoolStartupLifecycle } = loadTs('src/main/poolStartupLifecycle.ts'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  // Baseline behavior: PTY spawn has no correlated startup observer yet.
  PoolStartupLifecycle = class {
    spawned() {}
    sessionStart() { return undefined; }
    exited() { return undefined; }
    expire() { return undefined; }
    spawnError() { return undefined; }
    pending() { return []; }
  };
}

const launch = () => new PoolStartupLifecycle({ observationMs: 5_000 });

test('successful pooled PTY spawn is pending until the matching provider SessionStart', () => {
  const lifecycle = launch();
  const spawn = lifecycle.spawned({ agentId: 'bulbasaur', claimId: 'claim-a', ptyId: 'pty-a', spawnedAt: 100 });

  assert.deepEqual(lifecycle.sessionStart({ agentId: 'bulbasaur', ptyId: 'pty-a', launchId: spawn.launchId, sessionId: 'session-a', at: 140 }), {
    kind: 'session-start', agentId: 'bulbasaur', claimId: 'claim-a', ptyId: 'pty-a', launchId: spawn.launchId, sessionId: 'session-a', at: 140
  });
  assert.deepEqual(lifecycle.pending(), []);
});

test('an explicit PTY exit settles the pooled launch as an early exit without exposing terminal output', () => {
  const lifecycle = launch();
  const spawn = lifecycle.spawned({ agentId: 'bulbasaur', claimId: 'claim-b', ptyId: 'pty-b', spawnedAt: 100 });

  assert.deepEqual(lifecycle.exited({ agentId: 'bulbasaur', ptyId: 'pty-b', exitCode: 1, signal: 0, at: 180 }), {
    kind: 'early-exit', agentId: 'bulbasaur', claimId: 'claim-b', ptyId: 'pty-b', launchId: spawn.launchId, exitCode: 1, signal: 0, at: 180
  });
  assert.deepEqual(lifecycle.pending(), []);
});

test('a pooled PTY that emits no SessionStart is observable when its bounded observation period ends', () => {
  const lifecycle = launch();
  const spawn = lifecycle.spawned({ agentId: 'bulbasaur', claimId: 'claim-c', ptyId: 'pty-c', spawnedAt: 100 });

  assert.equal(lifecycle.expire({ agentId: 'bulbasaur', claimId: 'claim-c', ptyId: 'pty-c', launchId: spawn.launchId, at: 5_099 }), undefined);
  assert.deepEqual(lifecycle.pending(), [{ agentId: 'bulbasaur', claimId: 'claim-c', ptyId: 'pty-c' }]);
  assert.deepEqual(lifecycle.expire({ agentId: 'bulbasaur', claimId: 'claim-c', ptyId: 'pty-c', launchId: spawn.launchId, at: 5_100 }), {
    kind: 'session-start-timeout', agentId: 'bulbasaur', claimId: 'claim-c', ptyId: 'pty-c', launchId: spawn.launchId, observationMs: 5_000, at: 5_100
  });
  assert.deepEqual(lifecycle.pending(), []);
});

test('expiry is bound to the exact launch when a PTY and claim are reused', () => {
  const lifecycle = launch();
  const firstSpawn = lifecycle.spawned({ agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused', spawnedAt: 100 });
  const secondSpawn = lifecycle.spawned({ agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused', spawnedAt: 100 });

  assert.equal(lifecycle.hasPending({ agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused', launchId: firstSpawn.launchId }), false);
  assert.equal(lifecycle.hasPending({ agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused', launchId: secondSpawn.launchId }), true);
  assert.equal(lifecycle.expire({ agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused', launchId: firstSpawn.launchId, at: 5_100 }), undefined);
  assert.deepEqual(lifecycle.pending(), [{ agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused' }]);
  assert.deepEqual(lifecycle.expire({ agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused', launchId: secondSpawn.launchId, at: 5_100 }), {
    kind: 'session-start-timeout', agentId: 'bulbasaur', claimId: 'claim-reused', ptyId: 'pty-reused', launchId: secondSpawn.launchId, observationMs: 5_000, at: 5_100
  });
});

const { HookServer } = loadTs('src/main/hooks.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

async function openSessionStartFixture(t, provider = 'claude') {
  const home = mkdtempSync(join(tmpdir(), 'pool-hook-'));
  let server;
  t.after(async () => {
    if (server?.server) {
      const closed = once(server.server, 'close');
      server.stop();
      await closed;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  const agentId = 'bulbasaur';
  const injection = await hive.ensureAgent({ id: agentId, name: 'Bulbasaur', cwd: home, provider });
  const shimPath = provider === 'gemini'
    ? join(dirname(injection.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH), 'gemini-hook.cjs')
    : join(hive.root(), 'bin', provider === 'grok' ? 'grok-hook.cjs' : 'cth-hook.cjs');
  const lifecycle = launch();
  const ptyId = 'pty-reused';
  const claimId = 'claim-reused';
  const sessionId = 'session-reused';
  const ptyToAgent = new Map();
  const settled = [];
  const arrivals = [];
  let arrivalAt;
  server = new HookServer(
    hive,
    () => null,
    () => ({ notifications: false }),
    undefined,
    undefined,
    (hookAgentId, event, _message, _source, hookSessionId, launchId) => {
      if (event !== 'SessionStart') return;
      // Camp resolves a hook's agent to the current PTY at receipt time.
      const currentPty = [...ptyToAgent].find(([, id]) => id === hookAgentId)?.[0];
      arrivals.push({ ptyId: currentPty, sessionId: hookSessionId, at: arrivalAt });
      const record = lifecycle.sessionStart({
        agentId: hookAgentId, ptyId: currentPty, launchId, sessionId: hookSessionId, at: arrivalAt
      });
      if (record) settled.push(record);
    }
  );
  server.start();
  if (!server.server.listening) await once(server.server, 'listening');

  function startPty(spawnedAt) {
    ptyToAgent.set(ptyId, agentId);
    return lifecycle.spawned({ agentId, ptyId, claimId, spawnedAt });
  }

  function startHook(launchId) {
    const child = spawn(process.execPath, [shimPath], {
      env: {
        ...process.env, AGENT_ID: agentId, HIVE_SOCK: hive.sockPath(), HIVE_POOL_LAUNCH_ID: String(launchId)
      },
      stdio: ['pipe', 'ignore', 'inherit']
    });
    const closed = once(child, 'close');
    return async (at) => {
      arrivalAt = at;
      const payload = provider === 'grok'
        ? { hookEventName: 'session_start', sessionId, source: 'resume' }
        : { hook_event_name: 'SessionStart', session_id: sessionId, source: 'resume' };
      child.stdin.end(JSON.stringify(payload));
      assert.deepEqual(await closed, [0, null]);
    };
  }

  return { home, agentId, ptyId, claimId, sessionId, ptyToAgent, startPty, startHook, lifecycle, arrivals, settled };
}

test('the SessionStart fixture is temporary and removed after the owning test ends', async (t) => {
  let home;
  await t.test('opens the SessionStart fixture', async (fixtureTest) => {
    ({ home } = await openSessionStartFixture(fixtureTest));
    assert.ok(existsSync(home));
  });
  assert.deepEqual({ parent: dirname(home), exists: existsSync(home) }, { parent: tmpdir(), exists: false });
});

for (const origin of ['previous', 'replacement']) {
  test(`SessionStart with a reused session ID arriving after respawn from the ${origin} launch`, async (t) => {
    const { agentId, ptyId, claimId, sessionId, ptyToAgent, startPty, startHook, lifecycle, arrivals, settled } =
      await openSessionStartFixture(t);
    const first = startPty(100);
    await startHook(first.launchId)(120);
    assert.deepEqual(settled.map((record) => record.launchId), [first.launchId]);

    // Hold the old shim's stdin open across exit/respawn so its frame arrives late.
    const delayed = origin === 'previous' ? startHook(first.launchId) : undefined;
    ptyToAgent.delete(ptyId);
    const replacement = startPty(150);
    await (delayed ?? startHook(replacement.launchId))(200);

    assert.deepEqual(arrivals, [{ ptyId, sessionId, at: 120 }, { ptyId, sessionId, at: 200 }]);
    const shouldRemainPending = origin === 'previous';
    assert.deepEqual(settled.map((record) => record.launchId),
      shouldRemainPending ? [first.launchId] : [first.launchId, replacement.launchId]);
    assert.equal(lifecycle.hasPending({ agentId, claimId, ptyId, launchId: replacement.launchId }), shouldRemainPending);
  });
}

for (const provider of ['gemini', 'grok']) {
  test(`${provider}'s SessionStart adapter carries the pool launch ID through HookServer`, async (t) => {
    const { startPty, startHook, settled } = await openSessionStartFixture(t, provider);
    const spawn = startPty(100);
    await startHook(spawn.launchId)(120);
    assert.deepEqual(settled.map((record) => record.launchId), [spawn.launchId]);
  });
}

test('a failed PTY spawn is reported as a bounded error and never becomes a ready session', () => {
  const lifecycle = launch();

  assert.deepEqual(lifecycle.spawnError({ agentId: 'bulbasaur', claimId: 'claim-d', reason: 'spawn_error', at: 100 }), {
    kind: 'spawn-error', agentId: 'bulbasaur', claimId: 'claim-d', reason: 'spawn_error', at: 100
  });
  assert.deepEqual(lifecycle.pending(), []);
});
