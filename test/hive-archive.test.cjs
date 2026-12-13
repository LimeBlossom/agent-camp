'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { HIVE_ARCHIVE_CJS } = loadTs('src/main/hiveArchive.ts');
const hiveTs = hiveSource();

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-archive-'));
  t.after(() => rmTree(root));
  const agentDir = path.join(root, 'agents', 'sender');
  fs.mkdirSync(agentDir, { recursive: true });
  const script = path.join(root, 'hive-archive.cjs');
  fs.writeFileSync(script, HIVE_ARCHIVE_CJS);
  const archive = path.join(agentDir, 'memory-archive.md');
  const run = (args, input, agent = agentDir) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      input,
      env: { ...process.env, AGENT_DIR: agent },
    });
  return { root, agentDir, archive, run };
}

test('hive-archive appends stdin under a dated header, creating the archive when absent', (t) => {
  const { archive, run } = setup(t);
  const first = run([], 'old fact one\n');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^appended \d+ bytes to .*memory-archive\.md\n$/);
  const second = run([], 'old fact two\n');
  assert.equal(second.status, 0, second.stderr);
  const text = fs.readFileSync(archive, 'utf8');
  assert.match(text, /^## Archived \d{4}-\d{2}-\d{2}\n\nold fact one\n/);
  assert.match(text, /old fact one\n[\s\S]*## Archived \d{4}-\d{2}-\d{2}\n\nold fact two\n$/);
});

test('hive-archive keeps existing archive text and appends a file argument', (t) => {
  const { root, archive, run } = setup(t);
  fs.writeFileSync(archive, '# Archive\n\nearlier\n');
  const source = path.join(root, 'superseded.md');
  fs.writeFileSync(source, 'superseded line\n');
  const result = run([source], undefined);
  assert.equal(result.status, 0, result.stderr);
  const text = fs.readFileSync(archive, 'utf8');
  assert.ok(text.startsWith('# Archive\n\nearlier\n'));
  assert.match(text, /## Archived \d{4}-\d{2}-\d{2}\n\nsuperseded line\n$/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'superseded line\n', 'source file is left alone');
});

test('hive-archive refuses empty input, a missing file, and a run without AGENT_DIR', (t) => {
  const { root, archive, run } = setup(t);
  const empty = run([], '');
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /nothing to archive/);
  const missing = run([path.join(root, 'nope.md')], undefined);
  assert.equal(missing.status, 1);
  const noAgent = run([], 'x\n', '');
  assert.equal(noAgent.status, 2);
  assert.match(noAgent.stderr, /usage: hive-archive/);
  assert.equal(fs.existsSync(archive), false, 'no archive is written on refusal');
});

test('worker step 2 routes archiving through hive-archive and forbids reading the archive', () => {
  const step2 = hiveTs.split('\n').find((line) => line.includes('When it outgrows that'));
  assert.ok(step2, 'step 2 line not found in hive.ts');
  assert.match(step2, /hive-archive/);
  assert.doesNotMatch(step2, /APPEND the older/);
  assert.doesNotMatch(step2, /cat >>/);
  assert.match(step2, /never Read the archive/);
});

test('PROTOCOL_MD names hive-archive as the way to move memory into the archive', () => {
  assert.match(hiveTs, /moved out of memory\.md by appending[^\n]*hive-archive/);
});

test('the runtime writes a hive-archive shim beside hive-ack and hive-send', () => {
  assert.match(hiveTs, /join\(dir, 'hive-archive'\)/);
  assert.match(hiveTs, /hiveAckSh\(process\.execPath, archiveCjs\)/);
});
