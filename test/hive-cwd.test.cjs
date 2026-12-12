'use strict';

/**
 * Ingestion guarantee: whatever the user types, the hive registry stores an
 * ABSOLUTE cwd. A `~/…` entry used to land verbatim and then read
 * "not absolute" / cwdValid:false forever, so the agent could never spawn.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-cwd-'));
}

function registryOf(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'hive', 'registry.json'), 'utf8'));
}

test('a "~/…" cwd is expanded before it reaches the registry', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);

  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'claude', cwd: '~' });

  const agent = registryOf(home).agents.a1;
  assert.equal(agent.cwd, os.homedir(), 'the registry must hold the resolved path');
  assert.equal(path.isAbsolute(agent.cwd), true);
  assert.equal(agent.cwdValid, true, 'the raw "~" is what made this false');
});

test('an absolute cwd is unchanged', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);

  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'claude', cwd: home });

  const agent = registryOf(home).agents.a1;
  assert.equal(agent.cwd, home);
  assert.equal(agent.cwdValid, true);
});

test('cwdValidity repairs a "~" left in an older registry', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);

  // Entries written before the fix are still on disk; reading one must not
  // report it as permanently invalid.
  assert.equal(hive.cwdValidity('~').valid, true);
  assert.equal(hive.cwdValidity(path.join('~', 'definitely-not-here-xyz')).valid, false,
    'expansion must not paper over a genuinely missing directory');
  assert.equal(hive.cwdValidity('relative/path').valid, false,
    'a relative path is still an error, not silently resolved');
});

test('a card start refreshes an invalid registry cwd to the folder it placed, and leaves a valid one alone', async (t) => {
  const home = tmpHome();
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  const clone = path.join(home, 'clone');
  fs.mkdirSync(clone);
  const other = path.join(home, 'other');
  fs.mkdirSync(other);

  await hive.ensureAgent({ id: 'a1', name: 'A', provider: 'claude', cwd: path.join(home, 'gone') });
  assert.equal(registryOf(home).agents.a1.cwdValid, false);
  hive.refreshInvalidCwd(path.join(home, 'hive'), 'a1', clone);
  assert.equal(registryOf(home).agents.a1.cwd, clone);
  assert.equal(registryOf(home).agents.a1.cwdValid, true);

  hive.refreshInvalidCwd(path.join(home, 'hive'), 'a1', other);
  assert.equal(registryOf(home).agents.a1.cwd, clone, 'a valid cwd is the Boss\'s to set');
});
