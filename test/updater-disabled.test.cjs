'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

test('a packaged build never asks for an update', async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-disabled-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const handlers = new Map();
  const loaded = [];
  const electron = {
    app: { isPackaged: true, getPath: () => userData, getVersion: () => '0.0.1', on() {} },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    shell: {}
  };
  const autoUpdater = { on() {}, checkForUpdates: async () => null, downloadUpdate: async () => [] };
  const load = Module._load;
  t.after(() => { Module._load = load; });
  Module._load = function (request, ...rest) {
    if (request === 'electron') return electron;
    if (request === 'electron-updater') { loaded.push(request); return { autoUpdater }; }
    return load.call(this, request, ...rest);
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  loadTs('src/main/updater.ts').initAutoUpdater(() => null);
  const refused = { ok: false, error: 'updates are disabled in this build' };
  assert.deepEqual(await handlers.get('update:checkNow')(), refused);
  assert.deepEqual(await handlers.get('update:download')(), refused);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(loaded, [], 'electron-updater was loaded');
});
