'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { tryLock, unlock } = loadTs('src/main/doneArchive.ts');

test('a fresh empty lock file (owner mid-write) is not stolen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockpartial-'));
  const lock = path.join(dir, 'x.lock');
  fs.writeFileSync(lock, '');
  assert.equal(tryLock(lock), false);
  assert.ok(fs.existsSync(lock));
});

test('an old empty lock file is stale and taken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockpartial-'));
  const lock = path.join(dir, 'x.lock');
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(tryLock(lock), true);
  unlock(lock);
});
