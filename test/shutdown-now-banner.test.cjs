// Shutdown now beside Cancel shutdown: the banner button, its preload bridge, the host channel and the main handler.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('hive:shutdownCampNow is an allowlisted host channel', () => {
  assert.match(read('src/shared/hostChannels.ts'), /'hive:shutdownCampNow'/);
});

test('preload bridges shutdownCampNow to the channel', () => {
  assert.match(read('src/preload/index.ts'), /shutdownCampNow: \(\)[^\n]*ipcRenderer\.invoke\('hive:shutdownCampNow'\)/);
});

test('main handler runs the when:now shutdown and clears the pending state only on success', () => {
  const src = read('src/main/mainPool.ts');
  const handler = src.slice(src.indexOf("ipcMain.handle('hive:shutdownCampNow'"));
  const body = handler.slice(0, handler.indexOf('\n  });') + 6);
  assert.match(body, /shutdownCampNow\('lime', \{ when: 'now' \}, false, shutdownNowAtRest\(ptyManager\.list\(\), ptyToAgent\)\)/);
  assert.match(body, /if \(result\.ok\) restartPending\.cancel\('lime', 'shutdown-now'\)/);
});

test('banner shows Shutdown now only for a pending, unfired shutdown, and asks first', () => {
  const src = read('src/renderer/src/components/RestartPendingBanner.tsx');
  assert.match(src, /\{shutdown && !state\.firedAt && !wrapUp && \(/);
  assert.match(src, /Shutdown now/);
  assert.match(src, /window\.confirm\(SHUTDOWN_NOW_CONFIRM\)/);
  assert.match(src, /window\.cth\.shutdownCampNow\(\)/);
  assert.match(src, /Cancel shutdown/);
});

test('Shutdown now: workers mid-step do not refuse it (their agents count as at rest)', () => {
  const { shutdownNowAtRest } = loadTs('src/main/shutdownNowAtRest.ts');
  const ptys = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  const ptyToAgent = new Map([['p1', 'bulba'], ['p2', 'snivy']]);
  assert.deepEqual([...shutdownNowAtRest(ptys, ptyToAgent)].sort(), ['bulba', 'snivy']);
});
