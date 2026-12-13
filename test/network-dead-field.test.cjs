'use strict';

// Card needs are the only network source (Lime pick A): the per-agent network
// field is gone from Edit Agent and IPC, and stale registry keys are dropped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const ROOT = path.join(__dirname, '..');

function tmpHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'md-netdead-')); }
function registryOf(home) { return JSON.parse(fs.readFileSync(path.join(home, 'hive', 'registry.json'), 'utf8')); }
function writeRegistry(home, reg) { fs.writeFileSync(path.join(home, 'hive', 'registry.json'), JSON.stringify(reg)); }

test('setWorkspace ignores a network field and never writes it', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'w1', name: 'W', provider: 'codex', cwd: home });
  hive.setWorkspace('w1', { unity: true, network: true });
  assert.equal(registryOf(home).agents.w1.network, undefined);
  assert.equal(hive.workspaceOf('w1').network, false);
});

test('dropInertNetworkFlags removes the stale registry network key once, leaving the rest', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'codex', cwd: home });
  await hive.ensureAgent({ id: 'a2', name: 'B', provider: 'codex', cwd: home });
  const reg = registryOf(home);
  reg.agents.a1.network = true;
  reg.agents.a1.unity = true;
  reg.agents.a2.network = false;
  writeRegistry(home, reg);
  assert.deepEqual(hive.dropInertNetworkFlags().sort(), ['a1', 'a2']);
  const after = registryOf(home);
  assert.ok(!('network' in after.agents.a1) && !('network' in after.agents.a2));
  assert.equal(after.agents.a1.unity, true);
  assert.deepEqual(hive.dropInertNetworkFlags(), []);
});

test('the modal holds no network state and the setWorkspace IPC carries none', () => {
  const modal = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/EditAgentModal.tsx'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.ok(!/\bnetwork\b|setNetwork/.test(modal), 'modal still touches network');
  const preload = fs.readFileSync(path.join(ROOT, 'src/preload/index.ts'), 'utf8');
  assert.ok(!/setWorkspace: \(id: string, patch: \{[^}]*network/.test(preload), 'setWorkspace patch type carries network');
  const main = indexSource();
  assert.ok(!/network: p\.network/.test(main), 'IPC still forwards network');
  assert.ok(/dropInertNetworkFlags\(\)/.test(main), 'migration not run on load');
});

test('validateHireManifest keeps its own doc comment', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/shared/hire.ts'), 'utf8');
  assert.match(src, /Validate an untrusted parsed JSON value[^\n]*\*\/\nexport function validateHireManifest/);
});
