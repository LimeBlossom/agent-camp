'use strict';
// Hive log 2026-12-23 04:42:24: a planned restart quit before its queued camp-quit row reached disk, so the crash guard
// started a second Camp (pid 3335428) beside the replacement (pid 3335274), and both ran a hive host on one hive.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const tempDir = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-quit-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('the camp-quit row is on disk before the teardown starts', (t) => {
  const { createCampQuit, quitLog } = loadTs('src/main/campQuit.ts');
  const root = tempDir(t);
  let atTeardown = '';
  createCampQuit({ log: quitLog(() => root), teardown: () => { atTeardown = fs.readFileSync(path.join(root, 'log.jsonl'), 'utf8'); } })('restart');
  const row = JSON.parse(atTeardown);
  assert.deepEqual([row.kind, row.via, typeof row.ts], ['camp-quit', 'restart', 'number']);
});

test('a quit with no hive root still tears down', () => {
  const { createCampQuit, quitLog } = loadTs('src/main/campQuit.ts');
  let torn = 0;
  createCampQuit({ log: quitLog(() => null), teardown: () => { torn++; } })('close');
  assert.equal(torn, 1);
});

test('the real quit uses the writer that does not queue', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainStall.ts'), 'utf8');
  assert.match(src, /createCampQuit\(\{ log: quitLog\(/);
});

test('a Camp whose profile lock names another live Camp is the second one', () => {
  const { otherInstance } = loadTs('src/main/instanceLock.ts');
  const link = () => 'host-3335274';
  assert.equal(otherInstance('/p', 3335428, link, () => true), 3335274);
  assert.equal(otherInstance('/p', 3335274, link, () => true), undefined, 'the owner starts');
  assert.equal(otherInstance('/p', 3335428, link, () => false), undefined, 'a dead owner holds nothing');
  assert.equal(otherInstance('/p', 3335428, () => { throw new Error('ENOENT'); }, () => true), undefined);
});

test('the lock is checked before the hive host starts', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainShell.ts'), 'utf8');
  const check = src.indexOf('otherInstance(app');
  assert.ok(check > 0 && check < src.indexOf('sup.start()'));
});
