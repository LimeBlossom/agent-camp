'use strict';

/**
 * An outbox file that is still being written (a shell redirect, a heredoc) must
 * not be dropped as malformed on its first read. A file that stays invalid once
 * it has settled is still quarantined as before.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-outbox-settle-'));
  t.after(() => rmTree(home));

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });

  const outbox = path.join(home, 'hive', 'agents', 'worker-1', 'outbox');
  return { hive, outbox };
}

const done = (body) => JSON.stringify({ to: 'god', act: 'inform', subject: 'hi', body, requires_reply: false });

/** Age a file's mtime past the settle window, as if it stopped being written long ago. */
function settle(file) {
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);
}

test('a file read while still being written (empty) is not dropped', async (t) => {
  const { hive, outbox } = await floor(t);
  const file = path.join(outbox, 'heredoc.json');
  fs.writeFileSync(file, '', 'utf8');

  assert.equal(hive.routeOnce(), 0);
  assert.equal(fs.existsSync(file), true, 'the file stays in the outbox while it settles');
  // Card 853: the wait is logged once as an outbox-skip row, never as a drop.
  assert.deepEqual(hive.logTail(500).filter((e) => e.file === 'heredoc.json').map((e) => [e.kind, e.reason]), [['outbox-skip', 'still-writing']]);
  assert.equal(hive.inbox('god-1').length, 0);

  fs.writeFileSync(file, done('written in full'), 'utf8');
  assert.equal(hive.routeOnce(), 1);
  assert.equal(hive.inbox('god-1')[0].body, 'written in full');
  assert.equal(fs.existsSync(path.join(outbox, '.sent', 'heredoc.json')), true);
});

test('a file truncated at first read and completed within the settle window is delivered', async (t) => {
  const { hive, outbox } = await floor(t);
  const file = path.join(outbox, 'partial.json');
  const full = done('complete body');
  fs.writeFileSync(file, full.slice(0, full.length >> 1), 'utf8');

  assert.equal(hive.routeOnce(), 0);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(hive.logTail(500).filter((e) => e.file === 'partial.json').map((e) => [e.kind, e.reason]), [['outbox-skip', 'still-writing']]);

  fs.writeFileSync(file, full, 'utf8');
  assert.equal(hive.routeOnce(), 1);
  assert.equal(hive.inbox('god-1')[0].body, 'complete body');
  assert.equal(hive.logTail(500).filter((e) => e.file === 'partial.json' && e.kind !== 'outbox-skip').length, 0);
});

test('a file that is still invalid once settled is quarantined as malformed', async (t) => {
  const { hive, outbox } = await floor(t);
  const file = path.join(outbox, 'stuck.json');
  fs.writeFileSync(file, '{"to":"god","body":', 'utf8');
  settle(file);

  assert.equal(hive.routeOnce(), 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(outbox, '.sent', 'bad-stuck.json')), true);
  const events = hive.logTail(500).filter((e) => e.file === 'stuck.json');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'drop');
  assert.equal(events[0].reason, 'malformed-json');
});
