'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-doc-reconcile-userdata-'));
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { app: { getPath: () => userDataDir } }
};
const { HiveManager } = loadTs('src/main/hive.ts');

test.after(() => rmTree(userDataDir));

const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'hot-reload.md'), 'utf8').replace(/\s+/g, ' ');

test('doc states protocol files reconcile at boot and on a spawn only when a sentinel is missing', () => {
  assert.match(doc, /At boot, `ensureHive\(\)` refreshes/);
  assert.match(doc, /only when the root changed or `tasks.json`, `PROTOCOL.md`, or `bin` is missing/);
  assert.doesNotMatch(doc, /on each agent spawn, `ensureHive/);
});

test('doc states kept events log once per file content per run', () => {
  assert.match(doc, /first skip of each file content in a run appends a `protocol-file-kept` event/);
});

test('an edited protocol file logs one protocol-file-kept across repeated reconciles', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-doc-kept-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  const events = [];
  const realAppend = hive.appendLog.bind(hive);
  hive.appendLog = (e) => { events.push(e); realAppend(e); };
  hive.ensureHive();
  const protocolPath = path.join(dir, 'hive', 'PROTOCOL.md');
  fs.appendFileSync(protocolPath, '\nlocal edit\n');
  hive.ensureHive();
  hive.ensureHive();
  const kept = events.filter((e) => e.kind === 'protocol-file-kept' && e.file === 'PROTOCOL.md');
  assert.equal(kept.length, 1);
});

test('a protocol file removed mid-session returns on the next spawn, as documented', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-doc-reconcile-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  const protocolPath = path.join(dir, 'hive', 'PROTOCOL.md');
  hive.ensureHive();
  assert.ok(fs.existsSync(protocolPath));
  fs.rmSync(protocolPath);
  await hive.ensureAgent({ id: 'god', name: 'Michael', isGod: true, provider: 'claude', cwd: dir }, {});
  assert.ok(fs.existsSync(protocolPath), 'spawn must reconcile the removed protocol file');
});
test('a spawn with tasks.json, PROTOCOL.md and bin present skips ensureHive, so a removed PROTOCOL-BOSS.md stays missing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-doc-once-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  const bossProtocolPath = path.join(dir, 'hive', 'PROTOCOL-BOSS.md');
  const agent = { id: 'god', name: 'Michael', isGod: true, provider: 'claude', cwd: dir };
  await hive.ensureAgent(agent, {});
  assert.ok(fs.existsSync(bossProtocolPath), 'first spawn runs the full bootstrap');
  let reruns = 0;
  const realEnsureHive = hive.ensureHive.bind(hive);
  hive.ensureHive = () => { reruns += 1; realEnsureHive(); };
  fs.rmSync(bossProtocolPath);
  await hive.ensureAgent(agent, {});
  await hive.ensureAgent(agent, {});
  assert.equal(reruns, 0, 'spawns with every sentinel present must not rerun ensureHive');
  assert.ok(!fs.existsSync(bossProtocolPath), 'a removed PROTOCOL-BOSS.md returns only at the next boot');
});
