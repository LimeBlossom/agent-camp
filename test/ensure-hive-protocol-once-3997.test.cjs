'use strict';

// Card 3997: ensureHive re-read and hashed the protocol files, rewrote .bundled-protocol-hashes.json and logged a
// log row on every call; with a caller running it several times a second the main thread lost ~45 s a minute. The
// protocol pass now runs only when a protocol file or the hash record changed on disk.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-protocol-once-'));
  t.after(() => rmTree(tmp));
  const hive = new HiveManager(() => tmp);
  hive.ensureHive();
  const root = hive.root();
  return { hive, root };
}

test('a repeat ensureHive with nothing changed reads no protocol file', (t) => {
  const { hive, root } = setup(t);
  const names = ['PROTOCOL.md', 'PROTOCOL-BOSS.md', 'COMMANDS.md', '.bundled-protocol-hashes.json'].map((n) => path.join(root, n));
  const reads = [];
  const real = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) { if (names.includes(String(p))) reads.push(String(p)); return real.call(this, p, ...rest); };
  try { for (let i = 0; i < 5; i++) hive.ensureHive(); } finally { fs.readFileSync = real; }
  assert.deepEqual(reads, []);
});

const backupTexts = (root) => fs.readdirSync(path.join(root, 'protocol-backups'))
  .map((f) => fs.readFileSync(path.join(root, 'protocol-backups', f), 'utf8'));

test('an edit made while Camp runs is seen on the next call, replaced and backed up', (t) => {
  const { hive, root } = setup(t);
  const proto = path.join(root, 'PROTOCOL.md');
  const bundled = fs.readFileSync(proto, 'utf8');
  fs.writeFileSync(proto, 'edited by hand\n');
  for (let i = 0; i < 3; i++) hive.ensureHive();
  assert.equal(fs.readFileSync(proto, 'utf8'), bundled);
  assert.deepEqual(backupTexts(root), ['edited by hand\n']);
});

test('a spawn still finds the protocol files in place', async (t) => {
  const { hive, root } = setup(t);
  fs.rmSync(path.join(root, 'PROTOCOL.md'));
  hive.ensureHive();
  assert.ok(fs.existsSync(path.join(root, 'PROTOCOL.md')));
});
