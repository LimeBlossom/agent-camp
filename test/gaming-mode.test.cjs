'use strict';
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const ROOT = join(__dirname, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');

test('isSteamGameUnit matches only app-steam-app*.scope', () => {
  const { isSteamGameUnit } = loadTs('src/main/gamingMode.ts');
  assert.equal(isSteamGameUnit('app-steam-app-12345.scope'), true);
  assert.equal(isSteamGameUnit('app-steam-app-QueensDomain-999.scope'), true);
  assert.equal(isSteamGameUnit('app-steam.scope'), false);
  assert.equal(isSteamGameUnit('app-steam-app-12345.service'), false);
  assert.equal(isSteamGameUnit('app-gnome-terminal.scope'), false);
  assert.equal(isSteamGameUnit('agents.slice'), false);
});

test('parseSystemdUnitSignal extracts UnitNew and UnitRemoved unit names from gdbus monitor lines', () => {
  const { parseSystemdUnitSignal } = loadTs('src/main/gamingMode.ts');
  assert.deepEqual(
    parseSystemdUnitSignal(
      "/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitNew ('app-steam-app-413150.scope', objectpath '/org/freedesktop/systemd1/unit/app_2dsteam_2dapp_2d413150_2escope')"
    ),
    { signal: 'UnitNew', unit: 'app-steam-app-413150.scope' }
  );
  assert.deepEqual(
    parseSystemdUnitSignal(
      "/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitRemoved ('app-steam-app-413150.scope', objectpath '/org/freedesktop/systemd1/unit/app_2dsteam_2dapp_2d413150_2escope')"
    ),
    { signal: 'UnitRemoved', unit: 'app-steam-app-413150.scope' }
  );
  assert.equal(
    parseSystemdUnitSignal("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.JobNew (uint32 1, objectpath '/x', 'foo.service')"),
    null
  );
  assert.equal(parseSystemdUnitSignal(''), null);
});

test('hasActiveSteamGame detects active/activating app-steam-app*.scope lines', () => {
  const { hasActiveSteamGame } = loadTs('src/main/gamingMode.ts');
  assert.equal(hasActiveSteamGame(''), false);
  assert.equal(hasActiveSteamGame('  \n'), false);
  assert.equal(
    hasActiveSteamGame('app-steam-app-12345.scope loaded active running Steam Game\n'),
    true
  );
  assert.equal(
    hasActiveSteamGame('app-steam-app-12345.scope loaded activating start Steam Game\n'),
    true
  );
  assert.equal(
    hasActiveSteamGame('app-gnome-terminal.scope loaded active running Terminal\n'),
    false
  );
});

test('createGamingModeMonitor reacts to Steam scope signals without polling and deduplicates transitions', async () => {
  const { createGamingModeMonitor } = loadTs('src/main/gamingMode.ts');

  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };

  let queryCount = 0;
  let activeInSystemd = false;
  const changes = [];

  const mon = createGamingModeMonitor({
    platform: 'linux',
    subscribe: async () => {},
    spawnMonitor: () => child,
    queryActive: async () => {
      queryCount += 1;
      return activeInSystemd;
    },
    onChange: (active) => changes.push(active),
  });

  mon.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(queryCount, 1);
  assert.equal(mon.isActive(), false);
  assert.deepEqual(changes, []);

  // Non-Steam unit signal must not trigger a query.
  child.stdout.emit(
    'data',
    Buffer.from("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitNew ('app-gnome-terminal.scope', objectpath '/x')\n")
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(queryCount, 1);

  // Steam game starts.
  activeInSystemd = true;
  child.stdout.emit(
    'data',
    Buffer.from("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitNew ('app-steam-app-100.scope', objectpath '/x')\n")
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(queryCount, 2);
  assert.equal(mon.isActive(), true);
  assert.deepEqual(changes, [true]);

  // Second Steam scope starts while first is still running -> stays true, no duplicate onChange.
  child.stdout.emit(
    'data',
    Buffer.from("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitNew ('app-steam-app-200.scope', objectpath '/y')\n")
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(queryCount, 3);
  assert.equal(mon.isActive(), true);
  assert.deepEqual(changes, [true]);

  // First Steam scope exits while second is still active -> stays true.
  child.stdout.emit(
    'data',
    Buffer.from("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitRemoved ('app-steam-app-100.scope', objectpath '/x')\n")
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(mon.isActive(), true);
  assert.deepEqual(changes, [true]);

  // Last Steam scope exits -> transitions back to false.
  activeInSystemd = false;
  child.stdout.emit(
    'data',
    Buffer.from("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitRemoved ('app-steam-app-200.scope', objectpath '/y')\n")
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(mon.isActive(), false);
  assert.deepEqual(changes, [true, false]);

  mon.stop();
  assert.equal(child.killed, true);
});

test('createGamingModeMonitor emits onChange(true) on start when a game is already running', async () => {
  const { createGamingModeMonitor } = loadTs('src/main/gamingMode.ts');
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};

  const changes = [];
  const mon = createGamingModeMonitor({
    platform: 'linux',
    subscribe: async () => {},
    spawnMonitor: () => child,
    queryActive: async () => true,
    onChange: (active) => changes.push(active),
  });
  mon.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(mon.isActive(), true);
  assert.deepEqual(changes, [true]);
  mon.stop();
});

test('createGamingModeMonitor restarts gdbus monitor on unexpected close and reconciles state', async () => {
  const { createGamingModeMonitor } = loadTs('src/main/gamingMode.ts');
  const children = [];
  let activeInSystemd = true;
  const changes = [];

  const mon = createGamingModeMonitor({
    platform: 'linux',
    subscribe: async () => {},
    restartDelayMs: 20,
    spawnMonitor: () => {
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      c.killed = false;
      c.kill = () => { c.killed = true; };
      children.push(c);
      return c;
    },
    queryActive: async () => activeInSystemd,
    onChange: (active) => changes.push(active),
  });

  mon.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(children.length, 1);
  assert.equal(mon.isActive(), true);
  assert.deepEqual(changes, [true]);

  // First gdbus process dies mid-game; game is still running, then monitor restarts.
  children[0].emit('close', 1, null);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(children.length, 2);
  assert.equal(mon.isActive(), true);

  // Game ends and restarted monitor catches UnitRemoved.
  activeInSystemd = false;
  children[1].stdout.emit(
    'data',
    Buffer.from("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitRemoved ('app-steam-app-100.scope', objectpath '/x')\n")
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(mon.isActive(), false);
  assert.deepEqual(changes, [true, false]);

  // stop() cancels any pending restart.
  children[1].emit('close', 1, null);
  mon.stop();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(children.length, 2);
});

test('createGamingModeMonitor does not spin-restart when gdbus is ENOENT', async () => {
  const { createGamingModeMonitor } = loadTs('src/main/gamingMode.ts');
  let spawns = 0;
  const mon = createGamingModeMonitor({
    platform: 'linux',
    subscribe: async () => {},
    restartDelayMs: 10,
    spawnMonitor: () => {
      spawns += 1;
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      c.kill = () => {};
      queueMicrotask(() => {
        const err = new Error('spawn gdbus ENOENT');
        err.code = 'ENOENT';
        c.emit('error', err);
        c.emit('close', null, null);
      });
      return c;
    },
    queryActive: async () => false,
  });

  mon.start();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawns, 1);
  mon.stop();
});

test('createGamingModeMonitor is a no-op on non-Linux platforms', () => {
  const { createGamingModeMonitor } = loadTs('src/main/gamingMode.ts');
  let spawned = false;
  const mon = createGamingModeMonitor({
    platform: 'win32',
    spawnMonitor: () => { spawned = true; return new EventEmitter(); },
    queryActive: async () => true,
  });
  mon.start();
  assert.equal(spawned, false);
  assert.equal(mon.isActive(), false);
  mon.stop();
});

test('isFloorPaused pauses the office scene ticker during gamingMode and resumes when cleared', () => {
  const { createTickerPauseGate, isFloorPaused } = loadTs('src/renderer/src/scene/office/tickerPause.ts');

  assert.equal(isFloorPaused({ fullscreenAgentId: null, ideOpen: false, docHidden: false, gamingMode: false }), false);
  assert.equal(isFloorPaused({ fullscreenAgentId: null, ideOpen: false, docHidden: false, gamingMode: true }), true);

  const ticker = { started: true, start() { this.started = true; }, stop() { this.started = false; } };
  const gate = createTickerPauseGate();
  gate.attach(ticker);

  gate.setPaused(isFloorPaused({ fullscreenAgentId: null, ideOpen: false, docHidden: false, gamingMode: true }));
  assert.equal(ticker.started, false);

  // Still paused if IDE is open when gaming ends.
  gate.setPaused(isFloorPaused({ fullscreenAgentId: null, ideOpen: true, docHidden: false, gamingMode: false }));
  assert.equal(ticker.started, false);

  // Resumes once gamingMode and all other pause conditions clear.
  gate.setPaused(isFloorPaused({ fullscreenAgentId: null, ideOpen: false, docHidden: false, gamingMode: false }));
  assert.equal(ticker.started, true);
});

test('main -> preload -> store -> OfficeFloor/DesktopWalkers gamingMode wiring is connected', () => {
  const mainIndex = indexSource();
  const preload = readSrc('src/preload/index.ts');
  const preloadDts = readSrc('src/preload/index.d.ts');
  const store = readSrc('src/renderer/src/store/store.ts');
  const appTsx = readSrc('src/renderer/src/App.tsx');
  const officeFloor = readSrc('src/renderer/src/scene/office/OfficeFloor.tsx');
  const desktopWalkers = readSrc('src/renderer/src/desktop/DesktopWalkers.tsx');

  assert.match(mainIndex, /createGamingModeMonitor/);
  assert.match(mainIndex, /app:getGamingMode/);
  assert.match(mainIndex, /app:gamingMode/);
  assert.match(preload, /getGamingMode/);
  assert.match(preload, /onGamingMode/);
  assert.match(preloadDts, /getGamingMode/);
  assert.match(preloadDts, /onGamingMode/);
  assert.match(store, /gamingMode:\s*boolean/);
  assert.match(store, /setGamingMode/);
  assert.match(readSrc('src/renderer/src/hooks/useGamingMode.ts'), /getGamingMode/);
  assert.match(readSrc('src/renderer/src/hooks/useGamingMode.ts'), /onGamingMode/);
  assert.match(appTsx, /useGamingMode/);
  assert.match(officeFloor, /gamingMode/);
  assert.match(desktopWalkers, /gamingMode/);
});

test('unityScopePrefix applies cgroup CPU/memory limits only while gamingMode is active', () => {
  const { unityScopePrefix } = loadTs('src/main/agentScope.ts');

  const normal = unityScopePrefix('unity-broker-1.scope', false);
  assert.ok(normal.includes('--slice=agents.slice'));
  assert.ok(normal.includes('--unit=unity-broker-1.scope'));
  assert.equal(normal.some((a) => a.startsWith('--property=CPUQuota=')), false);
  assert.equal(normal.some((a) => a.startsWith('--property=MemoryHigh=')), false);
  assert.equal(normal.at(-1), '--');

  const gaming = unityScopePrefix('unity-broker-1.scope', true);
  assert.ok(gaming.includes('--slice=agents.slice'));
  assert.ok(gaming.includes('--unit=unity-broker-1.scope'));
  assert.ok(gaming.some((a) => /^--property=CPUQuota=\d+%$/.test(a)));
  assert.ok(gaming.some((a) => /^--property=MemoryHigh=\d+[GM]$/.test(a)));
  assert.ok(gaming.some((a) => /^--property=CPUWeight=\d+$/.test(a)));
  assert.equal(gaming.at(-1), '--');
});

test('UnityBroker.setGamingMode updates live Unity scopes via systemctl set-property and retries startup race', async () => {
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { UnityBroker } = loadTs('src/main/unityBroker.ts');
  const { unityGamingProperties } = loadTs('src/main/agentScope.ts');

  const tmp = mkdtempSync(join(tmpdir(), 'unity-gaming-scope-'));
  try {
    const calls = [];
    let failFirst = true;
    const broker = new UnityBroker(withFixedMemory({
      hiveRoot: () => null,
      agent: () => null,
      notify: () => {},
      log: () => {},
      killGraceSec: 0.05,
      stallCheckMs: () => 60_000,
      wrapUnityScope: () => ({ file: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], scoped: true }),
      scopeRetryDelaysMs: [10, 20],
      setScopeProperties: async (unit, props) => {
        if (failFirst) {
          failFirst = false;
          throw new Error('Unit not loaded yet');
        }
        calls.push({ unit, props });
      },
    }));

    // No active scopes -> no setScopeProperties call.
    await broker.setGamingMode(false);
    assert.deepEqual(calls, []);

    // Start an active scoped run via runOnDisplay.
    const runPromise = broker.runOnDisplay('bwrap', tmp, tmp, ['-version'], {}, 0.3, '/tmp/nonexistent-x11');
    await new Promise((r) => setTimeout(r, 20));

    // Enabling gaming mode while the run is active retries past the initial startup error and applies bounds.
    await broker.setGamingMode(true);
    assert.equal(calls.length, 1);
    assert.match(calls[0].unit, /^unity-broker-\d+-.*\.scope$/);
    assert.deepEqual(calls[0].props, unityGamingProperties(true));

    // Disabling gaming mode clears the bounds on the same active scope.
    await broker.setGamingMode(false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].unit, calls[0].unit);
    assert.deepEqual(calls[1].props, unityGamingProperties(false));

    // Once the run settles, the scope is removed and no longer updated.
    await runPromise;
    await broker.setGamingMode(true);
    assert.equal(calls.length, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('monitor calls systemd Manager.Subscribe on every gdbus (re)start', async () => {
  const { createGamingModeMonitor } = loadTs('src/main/gamingMode.ts');
  const children = [];
  let subscribes = 0;
  const mon = createGamingModeMonitor({
    platform: 'linux',
    subscribe: async () => {},
    restartDelayMs: 20,
    spawnMonitor: () => {
      const c = new EventEmitter();
      c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {};
      children.push(c);
      return c;
    },
    subscribe: async () => { subscribes += 1; },
    queryActive: async () => false,
  });
  mon.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(subscribes, 1);
  children[0].emit('close', 1, null);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(children.length, 2);
  assert.equal(subscribes, 2);
  mon.stop();
});

test('default subscribe invokes gdbus call Manager.Subscribe', () => {
  const src = readSrc('src/main/gamingMode.ts');
  assert.match(src, /org\.freedesktop\.systemd1\.Manager\.Subscribe/);
});

test('a queryActive failure keeps the previous gaming state', async () => {
  const { createGamingModeMonitor } = loadTs('src/main/gamingMode.ts');
  let mode = 'true';
  const changes = [];
  let child;
  const mon = createGamingModeMonitor({
    platform: 'linux',
    subscribe: async () => {},
    spawnMonitor: () => {
      child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
      return child;
    },
    subscribe: async () => {},
    queryActive: async () => { if (mode === 'err') throw new Error('systemctl timeout'); return true; },
    onChange: (a) => changes.push(a),
  });
  mon.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(mon.isActive(), true);
  mode = 'err';
  child.stdout.emit('data', Buffer.from("/org/freedesktop/systemd1: org.freedesktop.systemd1.Manager.UnitRemoved ('app-steam-app-1.scope', objectpath '/x')\n"));
  await new Promise((r) => setImmediate(r));
  assert.equal(mon.isActive(), true);
  assert.deepEqual(changes, [true]);
  mon.stop();
});

test('default queryActive rejects on a systemctl error instead of resolving false', () => {
  const src = readSrc('src/main/gamingMode.ts');
  assert.doesNotMatch(src, /if \(err\) \{ resolve\(false\)/);
});

test('every renderer entry that draws the office subscribes to gamingMode', () => {
  const main = readSrc('src/renderer/src/main.tsx');
  const strip = readSrc('src/renderer/src/desktop/DesktopStrip.tsx');
  const app = readSrc('src/renderer/src/App.tsx');
  const hook = readSrc('src/renderer/src/hooks/useGamingMode.ts');
  assert.match(main, /DesktopStrip/);
  assert.match(hook, /onGamingMode/);
  assert.match(hook, /getGamingMode/);
  assert.match(strip, /useGamingMode\(\)/);
  assert.match(app, /useGamingMode\(\)/);
});

test('UnityBroker spawn passes the current gamingMode to wrapUnityScope', async () => {
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { UnityBroker } = loadTs('src/main/unityBroker.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'unity-gaming-spawn-'));
  try {
    for (const [viaDep, viaSet] of [[true, false], [false, true]]) {
      const seen = [];
      const broker = new UnityBroker(withFixedMemory({
        hiveRoot: () => null, agent: () => null, notify: () => {}, log: () => {},
        killGraceSec: 0.05, stallCheckMs: () => 60_000,
        gamingMode: () => viaDep,
        wrapUnityScope: (unit, gaming) => { seen.push(gaming); return { file: process.execPath, args: ['-e', ''], scoped: false }; },
      }));
      if (viaSet) await broker.setGamingMode(true);
      await broker.runOnDisplay('bwrap', tmp, tmp, ['-version'], {}, 0.3, '/tmp/nonexistent-x11');
      assert.deepEqual(seen, [true]);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
