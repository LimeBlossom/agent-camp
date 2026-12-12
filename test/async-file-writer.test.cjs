'use strict';

/**
 * Hive log/ledger appends and the fleet snapshot no longer block the Electron main
 * thread (which forwards keystrokes): they go through asyncFileWriter. These pin that
 * the async path keeps order, loses nothing, and that readers still see queued lines.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { AppendQueue, LatestWriter } = loadTs('src/main/asyncFileWriter.ts');
const { HiveManager, readTailLines } = loadTs('src/main/hive.ts');

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'md-asyncw-'));
  t.after(() => rmTree(d));
  return d;
}

test('appends are queued, not written on the calling tick, and land in order', async (t) => {
  const p = path.join(tmpDir(t), 'log.jsonl');
  const q = new AppendQueue();
  for (let i = 0; i < 500; i++) q.append(p, `${i}\n`);
  assert.equal(fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '', '', 'nothing written synchronously');
  await q.flush();
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n').map(Number);
  assert.deepEqual(lines, Array.from({ length: 500 }, (_, i) => i));
  assert.equal(q.unwritten(p), '');
});

test('flushSync writes what is still queued (process exit)', (t) => {
  const p = path.join(tmpDir(t), 'cost-ledger.jsonl');
  const q = new AppendQueue();
  q.append(p, 'a\n');
  q.append(p, 'b\n');
  q.flushSync();
  assert.ok(fs.readFileSync(p, 'utf8').endsWith('b\n'));
});

test('a snapshot burst writes the newest content and leaves no temp file', async (t) => {
  const dir = tmpDir(t);
  const p = path.join(dir, 'fleet.json');
  const w = new LatestWriter();
  for (let i = 0; i < 50; i++) w.write(p, JSON.stringify({ i }));
  await w.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')), { i: 49 });
  assert.deepEqual(fs.readdirSync(dir), ['fleet.json']);
});

test('readTailLines returns whole trailing lines from a file bigger than one chunk', (t) => {
  const p = path.join(tmpDir(t), 'log.jsonl');
  const rows = Array.from({ length: 5000 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(40) }));
  fs.writeFileSync(p, rows.join('\n') + '\n');
  const tail = readTailLines(p, 200).trim().split('\n');
  assert.ok(tail.length >= 200 && tail.length < 5000, 'reads only the end');
  assert.deepEqual(JSON.parse(tail[0]), JSON.parse(rows[rows.length - tail.length]), 'first line is whole');
  assert.equal(JSON.parse(tail[tail.length - 1]).i, 4999);
  assert.equal(readTailLines(p, 10000).trim().split('\n').length, 5000, 'short file: everything');
});

test('logTail sees an event appended this tick, before it reaches disk', async (t) => {
  const home = tmpDir(t);
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const hive = new HiveManager(() => home);
  hive.appendLog({ kind: 'probe-a' });
  hive.appendLog({ kind: 'probe-b' });
  assert.deepEqual(hive.logTail(2).map((e) => e.kind), ['probe-a', 'probe-b']);
  await hive.flushWrites();
  assert.deepEqual(hive.logTail(2).map((e) => e.kind), ['probe-a', 'probe-b']);
});

test('a read during an append that already landed, whole or in part, holds each line once', async (t) => {
  const p = path.join(tmpDir(t), 'log.jsonl');
  fs.writeFileSync(p, 'R\n');
  let release;
  const q = new AppendQueue((file, text) => new Promise((resolve) => { release = (bytes) => { fs.appendFileSync(file, text.slice(0, bytes)); resolve(); }; }));
  const read = () => q.withUnwritten(p, fs.readFileSync(p, 'utf8'), fs.statSync(p).size);
  q.append(p, 'R\nS\n');
  assert.equal(read(), 'R\nR\nS\n', 'nothing landed: the identical line on disk is a different row and stays');
  fs.appendFileSync(p, 'R\nS'); // the write in flight lands all but its last byte
  assert.equal(read(), 'R\nR\nS\n', 'part landed: the landed part is not read twice');
  q.append(p, 'T\n');
  assert.equal(read(), 'R\nR\nS\nT\n', 'a line queued behind the write follows it once');
  release(0);
  await new Promise((r) => setTimeout(r, 0));
  release(Infinity);
  await q.flush();
  assert.equal(read(), fs.readFileSync(p, 'utf8'));
});

test('LatestWriter does not rewrite a file whose content is already on disk (card 1917)', async (t) => {
  const dir = tmpDir(t);
  const p = path.join(dir, 'fleet.json');
  const calls = [];
  const w = new LatestWriter((file, content) => { calls.push(file); return fs.promises.writeFile(file, content, 'utf8'); });
  w.write(p, '{"a":1}');
  await w.flush();
  w.write(p, '{"a":1}');
  w.write(p, '{"a":1}');
  await w.flush();
  assert.equal(calls.length, 1, 'an unchanged snapshot costs no write');
  w.write(p, '{"a":2}');
  await w.flush();
  assert.equal(calls.length, 2);
  assert.equal(fs.readFileSync(p, 'utf8'), '{"a":2}');
});

test('card 1981: an identical snapshot restores a deleted or externally changed file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-latest-restore-'));
  try {
    const f = path.join(dir, 'state.json');
    const w = new LatestWriter();
    w.write(f, 'one');
    await w.flush();
    fs.rmSync(f);
    w.write(f, 'one');
    await w.flush();
    assert.equal(fs.readFileSync(f, 'utf8'), 'one', 'a deleted file is written again');
    fs.writeFileSync(f, 'edited');
    fs.utimesSync(f, new Date(0), new Date(1000));
    w.write(f, 'one');
    await w.flush();
    assert.equal(fs.readFileSync(f, 'utf8'), 'one', 'an externally changed file is restored');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
