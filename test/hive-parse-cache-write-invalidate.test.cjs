'use strict';
// Writes through writeJson/atomicWriteJson must drop the cached parse even when the stat key
// (mtime, size, inode) comes out unchanged: a rewrite inside one mtime tick at the same size.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-parse-cache-'));
  t.after(() => rmTree(home));
  return { home, hive: new HiveManager(() => home) };
}

// Pins mtime to one whole second so a second write lands in the same tick as the first.
const TICK_SECONDS = 1700000000;
function pinTick(p) {
  fs.utimesSync(p, TICK_SECONDS, TICK_SECONDS);
  return fs.statSync(p);
}
function sameTick(p, before) {
  const after = pinTick(p);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.equal(after.ino, before.ino);
}

test('writeJson in one mtime tick at the same size: readJsonCached returns the new value', (t) => {
  const { home, hive } = floor(t);
  const p = path.join(home, 'state.json');
  hive.writeJson(p, { v: 'aaaa' });
  const before = pinTick(p);
  assert.deepEqual(hive.readJsonCached(p, null), { v: 'aaaa' });
  hive.writeJson(p, { v: 'bbbb' });
  sameTick(p, before);
  assert.deepEqual(hive.readJsonCached(p, null), { v: 'bbbb' });
});

test('message rewritten in one mtime tick at the same size: readMessageFile returns the new body', (t) => {
  const { home, hive } = floor(t);
  const p = path.join(home, 'msg-1.json');
  const msg = (body) => ({ id: 'msg-1', from: 'w1', to: 'w2', act: 'inform', subject: 's', body, ts: 1 });
  hive.writeJson(p, msg('old body'));
  const before = pinTick(p);
  assert.equal(hive.readMessageFile(p).body, 'old body');
  hive.writeJson(p, msg('new body'));
  sameTick(p, before);
  assert.equal(hive.readMessageFile(p).body, 'new body');
});

test('atomicWriteJson drops both cached parses of the path', (t) => {
  const { home, hive } = floor(t);
  const p = path.join(home, 'msg-2.json');
  hive.atomicWriteJson(p, { id: 'msg-2', body: 'x' });
  hive.readJsonCached(p, null);
  hive.readMessageFile(p);
  assert.ok(hive.parseCache.has(p) && hive.messageCache.has(p));
  hive.atomicWriteJson(p, { id: 'msg-2', body: 'y' });
  assert.ok(!hive.parseCache.has(p), 'parseCache entry kept after atomicWriteJson');
  assert.ok(!hive.messageCache.has(p), 'messageCache entry kept after atomicWriteJson');
});

test('parseCache drops its entry when the file vanishes or stops parsing', (t) => {
  const { home, hive } = floor(t);
  const p = path.join(home, 'state-2.json');
  hive.writeJson(p, { v: 1 });
  assert.deepEqual(hive.readJsonCached(p, null), { v: 1 });
  assert.ok(hive.parseCache.has(p));
  fs.writeFileSync(p, '{not json');
  assert.equal(hive.readJsonCached(p, 'fb'), 'fb');
  assert.ok(!hive.parseCache.has(p), 'entry kept after a parse failure');
  hive.writeJson(p, { v: 2 });
  hive.readJsonCached(p, null);
  assert.ok(hive.parseCache.has(p));
  fs.unlinkSync(p);
  assert.equal(hive.readJsonCached(p, 'fb'), 'fb');
  assert.ok(!hive.parseCache.has(p), 'entry kept after the file vanished');
});

test('replayReviewedDone rewrite in one mtime tick at the same size: readMessageFile returns the new body', (t) => {
  const { home, hive } = floor(t);
  const outbox = path.join(home, 'agents', 'w1', 'outbox');
  const file = path.join(outbox, 'review-accepted-c1.json');
  const card = { id: 'c1', status: 'doing', assignee: 'w1', review: { done: { from: 'w1', subject: 's', body: 'aaaa' } } };
  hive.root = () => home;
  hive.reviewLedger = () => [card];
  hive.archiveStaleReplays = () => {};
  hive.replayReviewedDone('c1');
  const before = pinTick(file);
  assert.equal(hive.readMessageFile(file).body, 'aaaa');
  card.review.done.body = 'bbbb';
  hive.replayReviewedDone('c1');
  sameTick(file, before);
  assert.equal(hive.readMessageFile(file).body, 'bbbb');
});
