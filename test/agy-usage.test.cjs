'use strict';

/**
 * Antigravity agents leave no Claude transcript, so the floor showed them at
 * 0 tokens and "no activity yet" however hard they worked. Their usage is read
 * from agy's own conversation db, including updates committed to its WAL.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {};
const loadTs = require('../test-support/load-ts.cjs');

// The bundled better-sqlite3 binary targets Electron. Run the production SQL
// through Node's SQLite against a real fixture and assert the read-only options.
const originalLoad = Module._load;
let agyUsage;
try {
  Module._load = function (request, ...args) {
    if (request !== 'better-sqlite3') return originalLoad.call(this, request, ...args);
    return class {
      constructor(file, options) {
        assert.equal(options.readonly, true);
        assert.equal(options.fileMustExist, true);
        return new DatabaseSync(file, { readOnly: true });
      }
    };
  };
  agyUsage = loadTs('src/main/agyUsage.ts');
} finally {
  Module._load = originalLoad;
}
const { usageFromGenMetadata, agyConversationDb, agyUsageSample } = agyUsage;

function varint(n) { const out = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 0x80; out.push(b); } while (n); return out; }
function vfield(f, v) { return [...varint(f * 8), ...varint(v)]; }
function lfield(f, bytes) { return [...varint(f * 8 + 2), ...varint(bytes.length), ...bytes]; }

test('usage is read from fields 1.4.2 (input), 1.4.3 (output), 1.4.5 (cache read)', () => {
  const usage = [...vfield(1, 999), ...vfield(2, 255817), ...vfield(3, 14473), ...vfield(5, 2092086)];
  const blob = Uint8Array.from([...lfield(9, [1, 2, 3]), ...lfield(1, [...vfield(3, 7), ...lfield(4, usage)])]);
  assert.deepEqual(usageFromGenMetadata(blob), { input: 255817, output: 14473, cacheRead: 2092086 });
});

test('a blob that is not a protobuf adds nothing instead of throwing', () => {
  assert.deepEqual(usageFromGenMetadata(Uint8Array.from([0xff, 0xff, 0xff])), { input: 0, output: 0, cacheRead: 0 });
});

test('only a conversation-shaped id becomes a db path, and only antigravity agents are read', () => {
  assert.equal(agyConversationDb('../../etc/passwd'), null);
  assert.match(agyConversationDb('85ff9f7e-158e-4cbb-af63-16bb3c5379dc', '/r'), /\/r\/conversations\/85ff9f7e-158e-4cbb-af63-16bb3c5379dc\.db$/);
  assert.equal(agyUsageSample('a', 'claude', '85ff9f7e-158e-4cbb-af63-16bb3c5379dc'), undefined);
  assert.equal(agyUsageSample('a', 'antigravity', undefined), undefined);
});

const requiresSqlite = { skip: !DatabaseSync && 'SQLite fixture requires Node 22' };

function conversation(t, { wal = false } = {}) {
  const id = randomUUID();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-'));
  const dbPath = agyConversationDb(id, root);
  assert.ok(dbPath.startsWith(root + path.sep));
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  if (wal) db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)');
  const insert = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
  return {
    dbPath,
    insert(idx, input, cacheRead, output) {
      insert.run(idx, Buffer.from(lfield(1, lfield(4, [
        ...vfield(2, input), ...vfield(3, output), ...vfield(5, cacheRead),
      ]))));
    },
    sample(model) { return agyUsageSample('a', 'antigravity', id, model, root); },
  };
}

test('context occupancy follows the latest nonzero input plus cache read and can drop', requiresSqlite, (t) => {
  const db = conversation(t);
  db.insert(2, 100_000, 400_000, 4_000);
  db.insert(1, 60_000, 200_000, 1_000);
  db.insert(3, 0, 0, 50);
  const before = db.sample();
  assert.equal(before.contextUsed, 500_000);
  assert.deepEqual([before.input, before.cacheRead, before.output], [160_000, 600_000, 5_050]);

  db.insert(4, 20_000, 0, 500);
  const dbTime = fs.statSync(db.dbPath).mtimeMs;
  fs.utimesSync(db.dbPath, new Date(dbTime + 2_000), new Date(dbTime + 2_000));
  const after = db.sample();
  assert.equal(after.contextUsed, 20_000);
  assert.deepEqual([after.input, after.cacheRead, after.output], [180_000, 600_000, 5_550]);
});

test('a WAL-only commit refreshes cumulative totals and current context', requiresSqlite, (t) => {
  const db = conversation(t, { wal: true });
  const walPath = `${db.dbPath}-wal`;
  db.insert(1, 100, 300, 50);
  const dbMtime = fs.statSync(db.dbPath).mtimeMs;
  const walMtime = fs.statSync(walPath).mtimeMs;
  assert.equal(db.sample().input, 100);

  db.insert(2, 200, 600, 80);
  const later = new Date(walMtime + 2_000);
  fs.utimesSync(walPath, later, later);
  assert.equal(fs.statSync(db.dbPath).mtimeMs, dbMtime);
  assert.notEqual(fs.statSync(walPath).mtimeMs, walMtime);
  const refreshed = db.sample();
  assert.deepEqual([refreshed.input, refreshed.cacheRead, refreshed.output], [300, 900, 130]);
  assert.equal(refreshed.contextUsed, 800);
});

test('Antigravity reports the context window for the agent model', requiresSqlite, (t) => {
  const db = conversation(t);
  db.insert(1, 50_000, 50_000, 1_000);
  for (const [model, limit] of [
    ['gemini-4-neon-medium', 1_000_000],
    ['Gemini 4 Hydrogen (High)', 1_000_000],
    ['gemini-4-carbon-medium', 1_000_000],
    ['claude-opus-5-5-high', 200_000],
  ]) {
    assert.equal(db.sample(model).contextLimit, limit, model);
  }
  assert.equal(db.sample().contextLimit, undefined);
});
