'use strict';

// A done waiting at the merge gate is routed again on every router pass. Each pass used to restamp the card's
// review and run the full hive bootstrap, rewriting the 20 MB ledger and the shims several times a second.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergeReviewStamp } = loadTs('src/main/mergeReviewStamp.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const DONE = { from: 'w1', subject: 'task-1 done', body: 'Branch: w1/x' };

test('a repeat routing of the same done leaves the merge-review stamp alone', () => {
  const first = mergeReviewStamp(undefined, 'rev', DONE, 100, '2026-12-11T00:00:00Z');
  assert.deepEqual(first, { by: 'rev', requestedAt: '2026-12-11T00:00:00Z', stage: 'merge-review', done: DONE, doneAt: 100 });
  assert.equal(mergeReviewStamp(first, 'rev', { ...DONE }, 100, '2026-12-11T00:00:05Z'), null);
});

test('two dones pending for one card settle on the newest instead of restamping each other every pass', () => {
  const older = { ...DONE, subject: 'task-1 done (round 1)' };
  const newer = { ...DONE, subject: 'task-1 review fix' };
  let review;
  const writes = [];
  for (let pass = 0; pass < 3; pass++) {
    for (const [done, at] of [[older, 100], [newer, 200]]) {
      const next = mergeReviewStamp(review, 'rev', done, at, 'pass' + pass);
      if (next) { review = next; writes.push(pass); }
    }
  }
  assert.deepEqual(writes, [0, 0]);
  assert.equal(review.done, newer);
});

test('a new done, another reviewer or another stage restamps the review', () => {
  const cur = mergeReviewStamp(undefined, 'rev', DONE, 100, 'a');
  assert.ok(mergeReviewStamp(cur, 'rev', { ...DONE, body: 'Branch: w1/y' }, 101, 'b'));
  assert.ok(mergeReviewStamp(cur, 'rev2', DONE, 100, 'b'));
  assert.ok(mergeReviewStamp({ ...cur, stage: 'reviewer' }, 'rev', DONE, 100, 'b'));
  assert.ok(mergeReviewStamp({ requestedAt: 'a' }, 'rev', DONE, 100, 'b'));
  assert.ok(mergeReviewStamp({ ...cur, doneAt: undefined }, 'rev', { ...DONE, body: 'other' }, 50, 'b'), 'a stamp from before doneAt existed is replaced once');
});

test('a ledger write does not rerun the hive bootstrap', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hot-write-'));
  t.after(() => rmTree(tmp));
  const hive = new HiveManager(() => tmp);
  hive.ensureHive();
  const root = hive.root();
  const proto = path.join(root, 'PROTOCOL.md');
  assert.ok(fs.existsSync(proto));
  fs.writeFileSync(proto, 'edited by hand\n');
  fs.rmSync(path.join(root, '.bundled-protocol-hashes.json'));
  hive.writeTasks([]);
  hive.writeTasks([]);
  assert.equal(fs.existsSync(path.join(root, '.bundled-protocol-hashes.json')), false, 'second bootstrap ran');
  assert.equal(fs.readFileSync(proto, 'utf8'), 'edited by hand\n');
});

test('a spawn does not rerun the hive bootstrap once app start ran it', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hot-spawn-'));
  t.after(() => rmTree(tmp));
  const hive = new HiveManager(() => tmp);
  hive.ensureHive();
  const root = hive.root();
  const hashes = path.join(root, '.bundled-protocol-hashes.json');
  fs.rmSync(hashes);
  await hive.ensureAgent({ id: 'w1', name: 'W1', provider: 'claude', cwd: tmp });
  await hive.ensureAgent({ id: 'w1', name: 'W1', provider: 'claude', cwd: tmp });
  assert.equal(fs.existsSync(hashes), false, 'spawn reran the bootstrap');
  assert.ok(fs.existsSync(path.join(root, 'agents', 'w1', 'inbox', '.done')), 'per-agent dirs still made');
});

test('a spawn reruns the bootstrap when the protocol or bin dir is gone', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hot-spawn-'));
  t.after(() => rmTree(tmp));
  const hive = new HiveManager(() => tmp);
  hive.ensureHive();
  const root = hive.root();
  for (const gone of ['PROTOCOL.md', 'bin']) {
    fs.rmSync(path.join(root, gone), { recursive: true });
    await hive.ensureAgent({ id: 'w1', name: 'W1', provider: 'claude', cwd: tmp });
    assert.ok(fs.existsSync(path.join(root, gone)), gone + ' restored by the spawn');
  }
});
