'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('header renders both a Restart and a Shut down when idle control', () => {
  const banner = read('src/renderer/src/components/RestartPendingBanner.tsx');
  assert.match(banner, /export function RestartNowButton/);
  assert.match(banner, /Shut down when idle/);
  const app = read('src/renderer/src/App.tsx');
  assert.match(app, /<RestartNowButton \/>/);
  assert.match(app, /<ShutdownWhenIdleButton \/>/);
});

test('Restart confirms, then calls the restart-now IPC, never the idle hold', () => {
  const banner = read('src/renderer/src/components/RestartPendingBanner.tsx');
  const fn = banner.slice(banner.indexOf('export function RestartNowButton'), banner.indexOf('export function ShutdownWhenIdleButton') > banner.indexOf('export function RestartNowButton') ? banner.indexOf('export function ShutdownWhenIdleButton') : undefined);
  assert.match(fn, /window\.confirm\(/);
  assert.match(fn, /window\.cth\.restartCampNow\(\)/);
  assert.doesNotMatch(fn, /setRestartPending/);
  assert.doesNotMatch(fn, /Restart when idle/);
});

test('IPC channel is registered, bridged, and runs restartCampNow with when:now', () => {
  assert.match(read('src/shared/hostChannels.ts'), /'hive:restartCampNow'/);
  assert.match(read('src/preload/index.ts'), /ipcRenderer\.invoke\('hive:restartCampNow'\)/);
  const pool = read('src/main/mainPool.ts');
  assert.match(pool, /ipcMain\.handle\('hive:restartCampNow'[\s\S]{0,300}restartCampNow\('lime', \{ when: 'now' \}\)/);
});
