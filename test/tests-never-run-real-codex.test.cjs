'use strict';

// Creating a Codex agent makes HiveManager run `codex features list` and `codex
// app-server`. The real binary calls chatgpt.com, so inside the agent jail every test
// run became a burst of net-deny events and net-allow asks to the Boss. Tests must get
// the stub in test-support/bin, whatever machine they run on.

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const STUB_DIR = path.resolve(__dirname, '..', 'test-support', 'bin');

/** Every argv word naming a binary called codex, from spawn and execFile, while `fn` runs. */
async function codexBinariesStartedBy(fn) {
  const seen = [];
  const orig = { spawn: cp.spawn, execFile: cp.execFile };
  for (const name of Object.keys(orig)) {
    cp[name] = function (file, args, ...rest) {
      for (const w of [file, ...(Array.isArray(args) ? args : [])]) {
        if (typeof w === 'string' && path.basename(w) === 'codex') seen.push(w);
      }
      return orig[name].call(this, file, args, ...rest);
    };
  }
  try { await fn(); } finally { Object.assign(cp, orig); }
  return seen;
}

test('a Codex agent created in a test starts only the test-support codex stub', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-no-real-codex-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'hive');
  const cwd = path.join(base, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  const started = await codexBinariesStartedBy(() =>
    hive.ensureAgent({ id: 'snivy-1', name: 'Snivy', provider: 'codex', cwd }));
  assert.ok(started.length > 0, 'ensureAgent should still run codex (the stub) for a codex agent');
  assert.deepEqual(started.filter((f) => path.dirname(f) !== STUB_DIR), []);
});

test('the codex stub refuses with a message naming why', () => {
  const r = cp.spawnSync(path.join(STUB_DIR, 'codex'), ['features', 'list'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /chatgpt\.com/);
});
