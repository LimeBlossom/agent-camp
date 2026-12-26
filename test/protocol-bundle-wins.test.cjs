'use strict';

// Card 693: the hive's PROTOCOL.md and PROTOCOL-BOSS.md stopped updating because a hand-edited copy was kept
// forever. The bundle now wins at every start; an edited copy is saved under <hive>/protocol-backups first.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { nodeHiveStore } = loadTs('src/main/hiveSeams.ts');

const NAMES = ['PROTOCOL.md', 'PROTOCOL-BOSS.md', 'COMMANDS.md'];
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-protocol-wins-'));
  t.after(() => rmTree(tmp));
  new HiveManager(() => tmp).ensureHive();
  const root = path.join(tmp, 'hive');
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
  const bundled = Object.fromEntries(NAMES.map((n) => [n, read(n)]));
  const backupDir = path.join(root, 'protocol-backups');
  const backups = () => (fs.existsSync(backupDir) ? fs.readdirSync(backupDir).sort() : []);
  const backupTexts = () => backups().map((f) => fs.readFileSync(path.join(backupDir, f), 'utf8'));
  /** A new Camp start on the same hive. */
  const start = (store) => {
    const hive = new HiveManager(() => tmp);
    if (store) hive.setStore(store);
    hive.ensureHive();
    return hive;
  };
  return { root, read, bundled, backupDir, backups, backupTexts, start };
}

test('a fresh hive has no protocol backups', (t) => {
  const { backups } = setup(t);
  assert.deepEqual(backups(), []);
});

test('an edited hive copy is replaced at the next start and its text is in the backup', (t) => {
  const { root, read, bundled, backups, backupTexts, start } = setup(t);
  const edited = NAMES.map((n) => bundled[n] + '\n## Added by hand to ' + n + '\n');
  NAMES.forEach((n, i) => fs.writeFileSync(path.join(root, n), edited[i]));
  start();
  for (const n of NAMES) assert.equal(read(n), bundled[n], n + ' is the bundle again');
  assert.deepEqual(backupTexts().sort(), [...edited].sort());
  const first = backups();
  start();
  start();
  assert.deepEqual(backups(), first, 'a second start makes no new backup');
});

test('an unedited copy of the previous bundle is replaced without a backup', (t) => {
  const { root, read, bundled, backups, start } = setup(t);
  const hashPath = path.join(root, '.bundled-protocol-hashes.json');
  const hashes = JSON.parse(fs.readFileSync(hashPath, 'utf8'));
  for (const n of NAMES) {
    fs.writeFileSync(path.join(root, n), 'the previous bundle of ' + n);
    hashes[n] = sha('the previous bundle of ' + n);
  }
  fs.writeFileSync(hashPath, JSON.stringify(hashes));
  start();
  for (const n of NAMES) assert.equal(read(n), bundled[n]);
  assert.deepEqual(backups(), []);
});

test('a copy whose backup does not match is left in place, and replaced once the backup can be written', (t) => {
  const { root, read, bundled, backupTexts, start } = setup(t);
  const edited = bundled['PROTOCOL.md'] + '\nby hand\n';
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), edited);
  start({ ...nodeHiveStore, writeText: (p, text) => nodeHiveStore.writeText(p, p.includes('protocol-backups') ? text.slice(0, 5) : text) });
  assert.equal(read('PROTOCOL.md'), edited, 'no overwrite without a matching backup');
  start();
  assert.equal(read('PROTOCOL.md'), bundled['PROTOCOL.md']);
  assert.deepEqual(backupTexts(), [edited]);
});

test('a backup that cannot be written keeps the hive copy and does not stop the start', (t) => {
  const { root, read, bundled, backupDir, start } = setup(t);
  const edited = bundled['PROTOCOL-BOSS.md'] + '\nby hand\n';
  fs.writeFileSync(path.join(root, 'PROTOCOL-BOSS.md'), edited);
  fs.writeFileSync(backupDir, 'a file where the backup folder belongs');
  start();
  assert.equal(read('PROTOCOL-BOSS.md'), edited);
});

// The rules that had been added by hand to the live hive copies and still hold now ship in the bundle.
test('the bundle carries the hand-added rules that are still in force', (t) => {
  const { bundled } = setup(t);
  const worker = bundled['PROTOCOL.md'];
  const boss = bundled['PROTOCOL-BOSS.md'];
  assert.match(worker, /hive\/bin\/worktree-art\.sh sync <main> <worktree>/);
  assert.match(boss, /## Delegate execution/);
  assert.match(boss, /Assign task execution to a worker or subagent before investigating or implementing it yourself/);
  assert.match(boss, /File every recommendation as a card with an open ASK ME decision before ending the turn/);
  assert.match(boss, /Only tag cards that really open pages/);
  assert.match(boss, /A `failed` push leaves the merge in place and files the ASK ME card to Lime/);
  assert.doesNotMatch(boss, /a `failed` push included, puts the target back/);
});
