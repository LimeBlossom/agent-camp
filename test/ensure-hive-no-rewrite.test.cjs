'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ensure-nowrite-ud-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userDataDir } } };
const { HiveManager } = loadTs('src/main/hive.ts');
test.after(() => rmTree(userDataDir));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'agents') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

test('a repeat ensureHive rewrites no shim or protocol file and logs a kept protocol once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ensure-nowrite-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  const root = path.join(dir, 'hive');
  hive.ensureHive();
  const p = path.join(root, 'PROTOCOL.md');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8') + '\nlocal edit\n');
  hive.ensureHive();
  const old = new Date(Date.now() - 3600_000);
  const files = walk(root).filter((f) => !f.endsWith('log.jsonl'));
  assert.ok(files.some((f) => f.includes(path.join('bin', 'runtime'))), 'shims were written');
  for (const f of files) fs.utimesSync(f, old, old);
  for (let i = 0; i < 3; i++) hive.ensureHive();
  const touched = files.filter((f) => fs.statSync(f).mtimeMs > old.getTime() + 1000);
  assert.deepEqual(touched, []);
  await hive.flushWrites();
  const log = logText(hive);
  assert.equal(log.split('\n').filter((l) => l.includes('protocol-file-kept')).length, 1);
});

test('the hive repo ignores the unity history files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ensure-nowrite-'));
  t.after(() => rmTree(dir));
  new HiveManager(() => dir).ensureHive();
  const ignored = fs.readFileSync(path.join(dir, 'hive', '.gitignore'), 'utf8').split('\n');
  for (const f of ['unity-run-history.json', 'unity-repeat-history.json']) assert.ok(ignored.includes(f), f);
});

test('a changed shim body is still refreshed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ensure-nowrite-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  hive.ensureHive();
  const shim = path.join(dir, 'hive', 'bin', 'runtime', 'node');
  fs.writeFileSync(shim, 'stale');
  hive.ensureHive();
  assert.notEqual(fs.readFileSync(shim, 'utf8'), 'stale');
});
