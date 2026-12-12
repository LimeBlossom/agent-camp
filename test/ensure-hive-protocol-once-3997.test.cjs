'use strict';

// Card 3997: ensureHive re-read and hashed the protocol files, rewrote .bundled-protocol-hashes.json and logged a
// protocol-file-kept row on every call; with a caller running it several times a second the main thread lost ~45 s a
// minute. The protocol pass now runs only when a protocol file or the hash record changed on disk, and a kept file is
// logged once per content.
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

test('an edit made while Camp runs is seen on the next call and kept', (t) => {
  const { hive, root } = setup(t);
  const proto = path.join(root, 'PROTOCOL.md');
  fs.writeFileSync(proto, 'edited by hand\n');
  for (let i = 0; i < 3; i++) hive.ensureHive();
  assert.equal(fs.readFileSync(proto, 'utf8'), 'edited by hand\n');
  assert.equal(hive.logTail(200).filter((e) => e.kind === 'protocol-file-kept').length, 1);
});

test('a hand-edited protocol file is logged as kept once per boot, not once per call', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-protocol-kept-'));
  t.after(() => rmTree(tmp));
  const first = new HiveManager(() => tmp);
  first.ensureHive();
  const root = first.root();
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), 'edited by hand\n');
  // A new boot: the edit is seen and kept, and said once however often the bootstrap runs.
  const boot = new HiveManager(() => tmp);
  for (let i = 0; i < 5; i++) boot.ensureHive();
  const kept = boot.logTail(200).filter((e) => e.kind === 'protocol-file-kept');
  assert.equal(kept.length, 1, JSON.stringify(kept));
  assert.equal(fs.readFileSync(path.join(root, 'PROTOCOL.md'), 'utf8'), 'edited by hand\n', 'the edit is kept');
});

test('a spawn still finds the protocol files in place', async (t) => {
  const { hive, root } = setup(t);
  fs.rmSync(path.join(root, 'PROTOCOL.md'));
  hive.ensureHive();
  assert.ok(fs.existsSync(path.join(root, 'PROTOCOL.md')));
});
