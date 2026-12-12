/**
 * Every Claude session Camp launches (workers and the Boss) disables the lot-map
 * plugin in its per-session --settings, which wins over the user's settings per
 * key, so Kitty sessions keep the plugin and Camp sessions never open its pane.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');

async function settingsFor(meta) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-plugins-'));
  const hive = new HiveManager(() => home);
  const inj = await hive.ensureAgent({ provider: 'claude', cwd: home, ...meta }, {});
  const i = inj.args.indexOf('--settings');
  assert.ok(i >= 0, 'claude spawn carries --settings');
  return JSON.parse(fs.readFileSync(inj.args[i + 1], 'utf8'));
}

for (const meta of [{ id: 'jim-1', name: 'Jim' }, { id: 'god-1', name: 'Michael', isGod: true }]) {
  test(`${meta.isGod ? 'the Boss' : 'a worker'} starts with lot-map disabled and no other plugin touched`, async () => {
    const s = await settingsFor(meta);
    assert.deepEqual(s.enabledPlugins, { 'lot-map@lot-map': false });
  });
}
