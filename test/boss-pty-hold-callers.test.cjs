'use strict';
/** Held Boss PTY spawn (bossPtySpawnHold) and its callers (camp-boss-sdk-fallback-review-fixes, item 4):
 *  - spawnAgentCoreRaw / admitSpawn distinguishes a Boss hold ({ ok: false, held: true }) from a real failure;
 *  - useRestoreTeam (restoreAgents / wakeDormantAgent) reads a hold as held ("held while SDK Boss runs", no failure,
 *    no console.error alarm), while a real spawn failure still surfaces as a failure;
 *  - useHive Boss boot/respawn and autorevive do not set godStatus='failed' or alarm/retry on a hold. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const REPO = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

function loadRestoreTeam(spawnPtyImpl) {
  const errors = [];
  const origErr = console.error;
  console.error = (...args) => errors.push(args.map(String).join(' '));
  globalThis.window = {
    cth: {
      gitIsRepo: async () => false,
      chooseAgentModel: async () => ({ ok: false }),
      spawnPty: spawnPtyImpl
    }
  };
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'react') {
      return {
        createContext: () => ({ Provider: () => null, Consumer: () => null }),
        useSyncExternalStore: (_sub, get) => get(),
        useState: (v) => [v, () => {}],
        useRef: (v) => ({ current: v }),
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        useDebugValue: () => {},
        useEffect: () => {}
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    const { useStore } = loadTs('src/renderer/src/store/store.ts');
    const restoreMod = loadTs('src/renderer/src/hooks/useRestoreTeam.ts');
    return {
      useStore,
      ...restoreMod,
      errors,
      cleanup: () => {
        console.error = origErr;
        Module._load = origLoad;
      }
    };
  } catch (e) {
    console.error = origErr;
    Module._load = origLoad;
    throw e;
  }
}

const bossEntry = {
  id: 'god',
  name: 'Pikachu',
  isGod: true,
  cwd: '/tmp/hive',
  command: 'claude --dangerously-skip-permissions',
  provider: 'claude'
};

test('useRestoreTeam treats a held Boss PTY spawn ({ ok: false, held: true }) as held, not a failure', async (t) => {
  const ctx = loadRestoreTeam(async () => ({
    ok: false,
    held: true,
    error: 'the Boss headless SDK wake is running; its PTY session starts once that wake ends'
  }));
  t.after(ctx.cleanup);
  ctx.useStore.setState({ restorableAgents: [bossEntry], agents: [] });

  await ctx.useRestoreTeam(null).restoreTeam('god');
  const note = ctx.useRestoreTeam(null).restoreNote;

  assert.equal(ctx.errors.length, 0, 'a held Boss spawn must not log a failure alarm');
  assert.ok(note && !/failed/i.test(note), `restoreNote must not say failed, got: ${note}`);
  assert.match(note, /held while.*SDK Boss runs/i, `restoreNote must say held while SDK Boss runs, got: ${note}`);
});

test('useRestoreTeam still surfaces a real spawn failure ({ ok: false }) as a failure', async (t) => {
  const ctx = loadRestoreTeam(async () => ({ ok: false, error: 'binary missing' }));
  t.after(ctx.cleanup);
  ctx.useStore.setState({ restorableAgents: [bossEntry], agents: [] });

  await ctx.useRestoreTeam(null).restoreTeam('god');
  const note = ctx.useRestoreTeam(null).restoreNote;

  assert.ok(ctx.errors.length >= 1, 'a real failure still logs console.error');
  assert.match(note, /1 failed.*binary missing/, `restoreNote must surface real failure, got: ${note}`);
});

test('admitSpawn returns reason=boss-pty-held for Boss when bossHold is active, and admits workers', () => {
  const { admitSpawn, HeldStarts } = loadTs('src/main/spawnGate.ts');
  const { bossSpawnHoldFor } = loadTs('src/main/agentSdkScheduler.ts');
  const deps = {
    state: () => null,
    hasMail: () => false,
    cards: () => [],
    begin: () => () => {},
    held: new HeldStarts(),
    bossHold: bossSpawnHoldFor('god', (id) => id === 'god')
  };
  const bossRes = admitSpawn({ id: 'pty-god', hive: { id: 'god', isGod: true } }, null, deps);
  assert.equal(bossRes.release, undefined);
  assert.equal(bossRes.reason, 'boss-pty-held');
  assert.match(bossRes.error, /SDK wake/i);

  const workerRes = admitSpawn({ id: 'pty-w1', hive: { id: 'w1', isGod: false } }, null, deps);
  assert.equal(typeof workerRes.release, 'function');
  workerRes.release();
});

let cachedUseHive = null;
function loadUseHive(spawnPtyImpl) {
  if (cachedUseHive) {
    cachedUseHive.reset(spawnPtyImpl);
    return cachedUseHive;
  }
  let currentSpawnPty = spawnPtyImpl;
  const errors = [];
  const origErr = console.error;
  const effects = [];
  let prevEffects = [];
  const stateSlots = [];
  let stateIdx = 0;
  let refIdx = 0;
  const refSlots = [];
  let powerResumeCb = null;
  let bossRespawnCb = null;
  let livePtys = [];
  let currentHookCleanup = null;

  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, k) => Object.is(v, b[k]));
  let rerenderFn = null;

  globalThis.self = globalThis;
  globalThis.document = { createElement: () => ({ style: {}, dataset: {}, className: '', appendChild: () => {}, remove: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) };
  const cthBase = {
    listPtys: async () => livePtys,
    hiveRegistry: async () => ({ agents: { god: { id: 'god', name: 'Pikachu' } } }),
    chooseAgentModel: async () => ({ ok: false }),
    updateConfig: async () => ({}),
    getConfig: async () => ({ onboardingComplete: true, harnessHome: '/tmp/hive', godProvider: 'claude' }),
    gitIsRepo: async () => false,
    killPty: async () => ({ ok: true }),
    spawnPty: (...a) => currentSpawnPty(...a),
    submitPty: () => {},
    installSettled: async () => null,
    hiveLiveModels: async () => ({}),
    hivePendingRequests: async () => [],
    hiveTakeWakeRequests: async () => [],
    onPowerResume: (cb) => { powerResumeCb = cb; return () => { powerResumeCb = null; }; },
    onHiveBossRespawnDue: (cb) => { bossRespawnCb = cb; return () => { bossRespawnCb = null; }; },
    rosterReadSync: () => null
  };
  globalThis.window = {
    cth: new Proxy(cthBase, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop === 'string' && prop.startsWith('on')) return () => () => {};
        return async () => ({});
      }
    })
  };

  const hiveWindow = globalThis.window;

  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'react') {
      return {
        createContext: () => ({ Provider: () => null, Consumer: () => null }),
        useEffect: (fn, deps) => { effects.push({ fn, deps }); },
        useRef: (v) => { const i = refIdx++; return refSlots[i] ?? (refSlots[i] = { current: v }); },
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
        useDebugValue: () => {},
        useState: (init) => {
          const i = stateIdx++;
          if (!(i in stateSlots)) stateSlots[i] = typeof init === 'function' ? init() : init;
          return [stateSlots[i], (next) => {
            const prev = stateSlots[i];
            const val = typeof next === 'function' ? next(prev) : next;
            if (!Object.is(prev, val)) {
              stateSlots[i] = val;
              queueMicrotask(() => rerenderFn?.());
            }
          }];
        },
        useSyncExternalStore: (_sub, get) => get()
      };
    }
    if (req.endsWith('.css')) return {};
    if (req === '@xterm/xterm') {
      return {
        Terminal: class {
          cols = 100; rows = 30;
          options = {};
          unicode = { activeVersion: '' };
          parser = { registerOscHandler: () => ({ dispose: () => {} }), registerCsiHandler: () => ({ dispose: () => {} }) };
          element = { dataset: {}, querySelector: () => null, querySelectorAll: () => [] };
          loadAddon() {}
          open() {}
          reset() {}
          clear() {}
          dispose() {}
          onData() { return { dispose: () => {} }; }
          registerLinkProvider() { return { dispose: () => {} }; }
          attachCustomKeyEventHandler() {}
        }
      };
    }
    if (req === '@xterm/addon-fit') {
      return { FitAddon: class { fit() {} } };
    }
    if (req === '@xterm/addon-unicode11') {
      return { Unicode11Addon: class {} };
    }
    if (req === '@/store/store' || req.endsWith('/store/store.ts')) return { ...storeMod, useStore: useStoreStub };
    if (req === '@/store/config') return configMod;
    if (req === '@/i18n') return { default: { t: (k) => k } };
    if (req === '@/components/terminalPool' || req.endsWith('/terminalPool.ts')) {
      return {
        acquireTerminal: () => ({ fit: { fit: () => {} }, term: { cols: 100, rows: 30 } }),
        disposeTerminal: () => {},
        resetTerminal: () => {},
        terminalAutomationBlockFor: () => null
      };
    }
    if (req === '@/scene/office/activeCast') return { activeCast: () => ({ bossCharacter: 'pikachu' }) };
    return origLoad.call(this, req, parent, isMain);
  };

  let storeMod, configMod, useStoreStub;
  try {
    storeMod = loadTs('src/renderer/src/store/store.ts');
    configMod = loadTs('src/renderer/src/store/config.ts');
    useStoreStub = Object.assign(
      (sel) => (typeof sel === 'function' ? sel(storeMod.useStore.getState()) : storeMod.useStore.getState()),
      { getState: storeMod.useStore.getState, setState: storeMod.useStore.setState, subscribe: storeMod.useStore.subscribe }
    );
    const { useHive } = loadTs('src/renderer/src/hooks/useHive.ts');
    console.error = (...args) => errors.push(args.map(String).join(' '));
    const runEffects = (forceAll) => {
      effects.length = 0;
      stateIdx = 0;
      refIdx = 0;
      useHive({ onboardingComplete: true, harnessHome: '/tmp/hive', godProvider: 'claude' });
      const nextEffects = effects.map((e, idx) => {
        const prev = prevEffects[idx];
        if (!forceAll && prev && depsEqual(prev.deps, e.deps)) return prev;
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        return { deps: e.deps, cleanup: e.fn() };
      });
      prevEffects = nextEffects;
      return () => {
        for (const e of prevEffects) if (typeof e.cleanup === 'function') e.cleanup();
        prevEffects = [];
      };
    };
    const runHook = () => {
      rerenderFn = () => { if (currentHookCleanup) currentHookCleanup = runEffects(false); };
      currentHookCleanup = runEffects(true);
      return () => {
        rerenderFn = null;
        currentHookCleanup?.();
        currentHookCleanup = null;
      };
    };
    cachedUseHive = {
      useStore: storeMod.useStore,
      runHook,
      effects,
      errors,
      setLivePtys: (v) => { livePtys = v; },
      firePowerResume: (dead) => powerResumeCb?.({ dead }),
      askBossRespawn: () => bossRespawnCb({ agentId: 'god' }),
      reset: (nextSpawnPty) => {
        globalThis.window = hiveWindow; // loadRestoreTeam installs its own
        currentSpawnPty = nextSpawnPty;
        errors.length = 0;
        livePtys = [];
        stateSlots.length = 0;
        refSlots.length = 0;
        prevEffects = [];
        rerenderFn = null;
        currentHookCleanup = null;
        console.error = (...args) => errors.push(args.map(String).join(' '));
      },
      cleanup: () => {
        console.error = origErr;
      }
    };
    return cachedUseHive;
  } catch (e) {
    console.error = origErr;
    throw e;
  } finally {
    Module._load = origLoad;
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
}

test('useHive Boss boot keeps godStatus=booting on res.held and retries until Boss PTY starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => {
    calls++;
    if (calls === 1) return { ok: false, held: true, error: 'held by SDK wake' };
    return { ok: true, id: 'pty-god' };
  });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.useStore.setState({ agents: [], godStatus: 'booting' });

  unmount = ctx.runHook();
  // Advance past the 1200ms boot delay -> first spawnPty returns held: true
  t.mock.timers.tick(1200);
  await flushMicrotasks();

  assert.equal(calls, 1);
  assert.equal(ctx.useStore.getState().godStatus, 'booting', 'held boot must stay booting, not ready or failed');
  assert.equal(ctx.useStore.getState().agents.find((a) => a.id === 'god'), undefined);

  // Advance past BOSS_HOLD_RETRY_MS (5000ms) -> retryTimer calls setGodEpoch(n => n + 1),
  // which triggers effect #1 to re-run without any manual hook re-invocation.
  t.mock.timers.tick(5000);
  await flushMicrotasks();
  t.mock.timers.tick(1200);
  await flushMicrotasks();

  assert.equal(calls, 2, 'held boot must retry spawnPty after hold delay');
  assert.equal(ctx.useStore.getState().godStatus, 'ready');
  assert.ok(ctx.useStore.getState().agents.find((a) => a.id === 'god'), 'Boss agent added once PTY starts');
  unmount();
});

test('useHive Boss boot sets godStatus=failed on a real spawn failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => {
    calls++;
    return { ok: false, error: 'binary missing' };
  });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.useStore.setState({ agents: [], godStatus: 'booting' });

  unmount = ctx.runHook();
  t.mock.timers.tick(1200);
  await flushMicrotasks();

  assert.equal(calls, 1);
  assert.equal(ctx.useStore.getState().godStatus, 'failed');
  unmount();
});

test('useHive autorevive schedules a retry on res.held without console.error and recovers Boss PTY', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => {
    calls++;
    if (calls === 1) return { ok: false, held: true, error: 'held by SDK wake' };
    return { ok: true, id: 'pty-god' };
  });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.setLivePtys([{ id: 'pty-god' }]);
  ctx.useStore.setState({
    agents: [{
      id: 'god', name: 'Pikachu', character: 'pikachu', accent: 'lemon',
      description: 'Boss', project: 'hive', tmuxTarget: '', cwd: '/tmp/hive',
      status: 'error', action: 'wedged', progress: 0, currentStation: 'desk',
      ptyId: 'pty-god', command: 'claude', provider: 'claude', isGod: true
    }],
    godStatus: 'ready'
  });

  unmount = ctx.runHook();
  ctx.firePowerResume(['pty-god']);
  await flushMicrotasks();

  assert.deepEqual(ctx.errors, [], 'held autorevive must not log a failure alarm or throw');
  assert.equal(calls, 1);
  assert.equal(ctx.useStore.getState().agents.find((a) => a.id === 'god')?.status, 'error');

  // Advance past BOSS_HOLD_RETRY_MS (5000ms) -> retry runs and revives Boss PTY
  t.mock.timers.tick(5000);
  await flushMicrotasks();

  assert.equal(calls, 2, 'held autorevive must retry once hold delay elapses');
  const god = ctx.useStore.getState().agents.find((a) => a.id === 'god');
  assert.equal(god?.status, 'idle');
  assert.equal(god?.action, 'revived after sleep');
  unmount();
});

test('useHive autorevive logs console.error on a real spawn failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => {
    calls++;
    return { ok: false, error: 'spawn crashed' };
  });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.setLivePtys([{ id: 'pty-god' }]);
  ctx.useStore.setState({
    agents: [{
      id: 'god', name: 'Pikachu', character: 'pikachu', accent: 'lemon',
      description: 'Boss', project: 'hive', tmuxTarget: '', cwd: '/tmp/hive',
      status: 'error', action: 'wedged', progress: 0, currentStation: 'desk',
      ptyId: 'pty-god', command: 'claude', provider: 'claude', isGod: true
    }],
    godStatus: 'ready'
  });

  unmount = ctx.runHook();
  ctx.firePowerResume(['pty-god']);
  await flushMicrotasks();

  assert.equal(calls, 1);
  assert.ok(ctx.errors.some((e) => e.includes('[autorevive] respawn failed') && e.includes('spawn crashed')));
  unmount();
});

// ---- review ea649f948#2: the held retries back off and stop after a bound ---------------------------------------------

test('a Boss boot held by a wake that never ends backs off, stops after the bound, and sets failed once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => { calls++; return { ok: false, held: true, error: 'held by SDK wake' }; });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.useStore.setState({ agents: [], godStatus: 'booting' });
  unmount = ctx.runHook();
  t.mock.timers.tick(1200);
  await flushMicrotasks();
  assert.equal(calls, 1);
  // Backoff: the second try is NOT at the old fixed 5s + boot delay beat repeated; the gap doubles.
  t.mock.timers.tick(5000); await flushMicrotasks(); t.mock.timers.tick(1200); await flushMicrotasks();
  assert.equal(calls, 2);
  t.mock.timers.tick(5000 + 1200); await flushMicrotasks();
  assert.equal(calls, 2, 'second gap is longer than the first');
  for (let i = 0; i < 40; i++) { t.mock.timers.tick(60_000 + 1200); await flushMicrotasks(); }
  const total = calls;
  assert.ok(total <= 8, 'bounded retries, got ' + total);
  assert.equal(ctx.useStore.getState().godStatus, 'failed', 'one visible end state once the bound is spent');
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(60_000 + 1200); await flushMicrotasks(); }
  assert.equal(calls, total, 'no retry after the bound');
});

test('autorevive held by a wake that never ends backs off, stops after the bound with one tile notice, no extra kills', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => { calls++; return { ok: false, held: true, error: 'held by SDK wake' }; });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.setLivePtys([{ id: 'pty-god' }]);
  ctx.useStore.setState({ agents: [{
      id: 'god', name: 'Pikachu', character: 'pikachu', accent: 'lemon',
      description: 'Boss', project: 'hive', tmuxTarget: '', cwd: '/tmp/hive',
      status: 'error', action: 'wedged', progress: 0, currentStation: 'desk',
      ptyId: 'pty-god', command: 'claude', provider: 'claude', isGod: true
    }], godStatus: 'ready' });
  unmount = ctx.runHook();
  ctx.firePowerResume(['pty-god']);
  await flushMicrotasks();
  assert.equal(calls, 1);
  t.mock.timers.tick(5000); await flushMicrotasks();
  assert.equal(calls, 2);
  t.mock.timers.tick(5000); await flushMicrotasks();
  assert.equal(calls, 2, 'second gap is longer than the first');
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(60_000); await flushMicrotasks(); }
  const total = calls;
  assert.ok(total <= 8, 'bounded retries, got ' + total);
  assert.match(ctx.useStore.getState().agents.find((a) => a.id === 'god').action, /still held by its SDK wake/);
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(60_000); await flushMicrotasks(); }
  assert.equal(calls, total, 'no retry after the bound');
  assert.deepEqual(ctx.errors, [], 'no failure alarm');
});

test('revive of an agent that vanished clears its stamp so a later revive is not blocked for 8s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => { calls++; return { ok: true, id: 'pty-god' }; });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.setLivePtys([{ id: 'pty-god' }]);
  ctx.useStore.setState({ agents: [], godStatus: 'ready' });
  unmount = ctx.runHook();
  ctx.firePowerResume(['pty-god']);
  await flushMicrotasks();
  assert.equal(calls, 0, 'nothing to respawn for an unknown id');
  ctx.useStore.setState({ agents: [{
      id: 'god', name: 'Pikachu', character: 'pikachu', accent: 'lemon',
      description: 'Boss', project: 'hive', tmuxTarget: '', cwd: '/tmp/hive',
      status: 'error', action: 'wedged', progress: 0, currentStation: 'desk',
      ptyId: 'pty-god', command: 'claude', provider: 'claude', isGod: true
    }] });
  ctx.firePowerResume(['pty-god']);
  await flushMicrotasks();
  assert.equal(calls, 1, 'the agent is back: its revive is not debounced by the vanished attempt');
});

test('restore note for a mixed restored, held and failed run names each and says the held Boss is not retried', async (t) => {
  const ctx = loadRestoreTeam(async (o) => {
    if (o.hive?.id === 'god' || o.id === 'god' || o.id === 'pty-god') return { ok: false, held: true, error: 'held' };
    if (o.hive?.id === 'w2') return { ok: false, error: 'binary missing' };
    return { ok: true, id: o.id };
  });
  t.after(ctx.cleanup);
  const w = (id) => ({ id, name: id, cwd: '/tmp/hive', command: 'claude', provider: 'claude' });
  ctx.useStore.setState({ restorableAgents: [bossEntry, w('w1'), w('w2')], agents: [] });
  await ctx.useRestoreTeam(null).restoreTeam();
  const note = ctx.useRestoreTeam(null).restoreNote;
  assert.match(note, /restored 1/);
  assert.match(note, /1 held while SDK Boss runs/);
  assert.match(note, /restore again once its wake ends/, 'says the held Boss is not auto-retried');
  assert.match(note, /1 failed.*w2: binary missing/);
});

/** Main asks for the Boss, then the renderer's 1200ms boot delay runs out. */
async function askRespawn(t, ctx) {
  await ctx.askBossRespawn();
  await flushMicrotasks();
  t.mock.timers.tick(1200);
  await flushMicrotasks();
}

// 2026-12-22: the Boss started at 2:55 pm, its host died (hive-host-exit why=hang) at 3:25 pm, and boss-respawn-due then
// logged every minute with no spawn.
test('a Boss lost with its host is started again in the window that already started it once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => { calls++; ctx.setLivePtys([{ id: 'pty-god' }]); return { ok: true, id: 'pty-god' }; });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.useStore.setState({ agents: [], godStatus: 'booting' });
  unmount = ctx.runHook();
  t.mock.timers.tick(1200);
  await flushMicrotasks();
  assert.equal(calls, 1);

  await askRespawn(t, ctx);
  assert.equal(calls, 1, 'a live Boss is left alone');

  for (const expected of [2, 3]) {
    ctx.setLivePtys([]);
    await askRespawn(t, ctx);
    assert.equal(calls, expected);
    assert.equal(ctx.useStore.getState().godStatus, 'ready');
  }
});

test('a Boss start rejected by a dying host is failed, then retried on the next ask', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let calls = 0;
  const ctx = loadUseHive(async () => {
    if (++calls === 1) throw new Error('hive host exited');
    return { ok: true, id: 'pty-god' };
  });
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); t.mock.timers.reset(); });
  ctx.useStore.setState({ agents: [], godStatus: 'booting' });
  unmount = ctx.runHook();
  t.mock.timers.tick(1200);
  await flushMicrotasks();
  assert.equal(ctx.useStore.getState().godStatus, 'failed');

  await askRespawn(t, ctx);
  assert.equal(calls, 2);
  assert.equal(ctx.useStore.getState().godStatus, 'ready');
});

test('a fresh Boss boot types no /remote-control and still types its orientation prompt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let spawned = false;
  const ctx = loadUseHive(async () => { spawned = true; return { ok: true, id: 'pty-god' }; });
  const { installSettled, submitPty, listPtys } = window.cth;
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); Object.assign(window.cth, { installSettled, submitPty, listPtys }); t.mock.timers.reset(); });
  const typed = [];
  Object.assign(window.cth, {
    installSettled: async () => ({ ok: true, resumed: false }),
    listPtys: async () => (spawned ? [{ id: 'pty-god', pid: 7, hasOutput: true }] : []),
    submitPty: async (...args) => { typed.push(args); return { ok: true }; }
  });
  ctx.useStore.setState({ agents: [], godStatus: 'booting' });
  unmount = ctx.runHook();
  for (let i = 0; i < 60; i++) { t.mock.timers.tick(500); for (let j = 0; j < 20; j++) await flushMicrotasks(); }
  const texts = typed.map((args) => String(args[1]));
  assert.equal(texts.some((text) => text.startsWith('/remote-control')), false, 'the Boss gets Remote Control from its launch flag, not a typed command');
  assert.ok(texts.length >= 1, 'the fresh Boss still gets its orientation prompt');
});

test('a Boss whose spawn was its installer is failed when the install ends without an agent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const ctx = loadUseHive(async () => ({ ok: true, id: 'pty-god' }));
  const { installSettled, submitPty } = window.cth;
  let unmount;
  t.after(() => { unmount?.(); ctx.cleanup(); Object.assign(window.cth, { installSettled, submitPty }); t.mock.timers.reset(); });
  let settle;
  const installing = new Promise((resolve) => { settle = resolve; });
  const typed = [];
  Object.assign(window.cth, { installSettled: () => installing, submitPty: async (...args) => { typed.push(args); return { ok: true }; } });
  ctx.useStore.setState({ agents: [], godStatus: 'booting' });
  unmount = ctx.runHook();
  t.mock.timers.tick(1200);
  await flushMicrotasks();
  settle({ ok: false, error: 'the install terminal closed' });
  await flushMicrotasks();
  assert.equal(ctx.useStore.getState().godStatus, 'failed');
  assert.deepEqual(typed, []);
});
