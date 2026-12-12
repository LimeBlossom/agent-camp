'use strict';

// Card 2421: a mission fire stamped lastFiredAt through writeConfig, a settings save. Its
// listeners queued a pool pass that Electron drained inside the timer (622 of a 658 ms run),
// and the config watcher then rebuilt every schedule. A stamp is run state, not a setting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mission-stamp-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userData } } };

const { writeConfig, readConfig, onConfigWritten, startConfigWatcher, stampMissionFired, configPath } = loadTs('src/main/config.ts');

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

const WATCH_DEBOUNCE_MS = 20;
const WATCH_SETTLE_MS = 400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mission = (id, extra = {}) => ({ id, label: id, intervalMs: 3_600_000, to: 'god', body: 'b', enabled: true, ...extra });

writeConfig({ missions: [mission('m1'), mission('m2', { lastFiredAt: 5 })] });
readConfig();

test('a mission stamp persists lastFiredAt on that mission only', () => {
  stampMissionFired('m1', 1234);
  const byId = Object.fromEntries(readConfig().missions.map((m) => [m.id, m]));
  assert.equal(byId.m1.lastFiredAt, 1234);
  assert.equal(byId.m2.lastFiredAt, 5);
  const onDisk = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  assert.equal(onDisk.missions.find((m) => m.id === 'm1').lastFiredAt, 1234, 'the stamp is on disk, so a restart keeps the cadence');
});

test('a mission stamp is not announced as a settings save', () => {
  const seen = [];
  const off = onConfigWritten((next) => seen.push(next));
  stampMissionFired('m1', 2000);
  off();
  assert.equal(seen.length, 0, 'config-written listeners (pool pass, window broadcast) must not run for a stamp');
  assert.equal(readConfig().missions.find((m) => m.id === 'm1').lastFiredAt, 2000);
});

test('the config watcher skips a mission stamp and still reloads for a setting', async () => {
  const reloads = [];
  const watcher = startConfigWatcher({ debounceMs: WATCH_DEBOUNCE_MS, onReload: (c) => reloads.push(c) });
  try {
    await sleep(WATCH_SETTLE_MS);
    reloads.length = 0;
    stampMissionFired('m1', 3000);
    await sleep(WATCH_SETTLE_MS);
    assert.equal(reloads.length, 0, 'a stamp must not rebuild schedules, timers and triggers');
    writeConfig({ notifications: true });
    await sleep(WATCH_SETTLE_MS);
    assert.ok(reloads.length >= 1, 'a real settings change still reloads');
  } finally {
    watcher.close();
  }
});

test('a stamp for an unknown mission leaves the file alone', () => {
  const before = fs.readFileSync(configPath(), 'utf8');
  stampMissionFired('no-such-mission', 1);
  assert.equal(fs.readFileSync(configPath(), 'utf8'), before);
});

test('two stamps inside one debounce window reload nothing; an edit between them still reloads', async () => {
  const reloads = [];
  const watcher = startConfigWatcher({ debounceMs: WATCH_DEBOUNCE_MS * 5, onReload: (c) => reloads.push(c) });
  try {
    await sleep(WATCH_SETTLE_MS);
    reloads.length = 0;
    stampMissionFired('m1', 4000);
    stampMissionFired('m2', 4001);
    await sleep(WATCH_SETTLE_MS);
    assert.equal(reloads.length, 0, 'a chain of stamps is still only run state');
    stampMissionFired('m1', 5000);
    writeConfig({ notifications: false });
    stampMissionFired('m2', 5001);
    await sleep(WATCH_SETTLE_MS);
    assert.ok(reloads.length >= 1, 'a settings edit between stamps still reloads');
  } finally {
    watcher.close();
  }
});
