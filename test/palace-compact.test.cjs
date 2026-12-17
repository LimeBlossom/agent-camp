'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {};
const loadTs = require('../test-support/load-ts.cjs');

const mod = loadTs('src/main/palaceCompact.ts');
const { compactPalace, compactPalaceIfDue, readLastCompactMs, COMPACT_RECORD_FILE, compactIntervalElapsed, COMPACT_INTERVAL_MS } = mod;
const skip = { skip: !DatabaseSync && 'SQLite fixture requires Node 22' };


function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palace-'));
  const db = new DatabaseSync(path.join(dir, 'chroma.sqlite3'));
  db.exec('CREATE VIRTUAL TABLE embedding_fulltext_search USING fts5(string_value)');
  db.exec('CREATE TABLE keep(id INTEGER PRIMARY KEY, t TEXT)');
  const ins = db.prepare('INSERT INTO embedding_fulltext_search(string_value) VALUES (?)');
  for (let r = 0; r < 4; r++) { db.exec('BEGIN'); for (let i = 0; i < 400; i++) ins.run('knockback displacement timing ' + i + ' ' + 'x'.repeat(200)); db.exec('COMMIT'); }
  db.exec("INSERT INTO keep(t) VALUES ('survivor')");
  db.exec('DELETE FROM embedding_fulltext_search WHERE rowid % 2 = 0');
  db.close();
  return dir;
}

test('compaction shrinks the store and keeps the rows and search working', skip, async () => {
  const dir = fixture();
  const r = await compactPalace(dir, 0);
  assert.strictEqual(r.ran, true);
  assert.ok(r.after < r.before, `${r.after} < ${r.before}`);
  const db = new DatabaseSync(path.join(dir, 'chroma.sqlite3'), { readOnly: true });
  assert.strictEqual(db.prepare("SELECT count(*) c FROM embedding_fulltext_search WHERE embedding_fulltext_search MATCH 'knockback'").get().c, 800);
  assert.strictEqual(db.prepare('SELECT t FROM keep').get().t, 'survivor');
  db.close();
});

test('below the size floor nothing runs', skip, async () => {
  assert.strictEqual((await compactPalace(fixture())).ran, false);
});

test('missing palace is a no-op', async () => {
  assert.strictEqual((await compactPalace('/nonexistent-palace-dir')).ran, false);
});

test('a missing python leaves the palace untouched', skip, async () => {
  const dir = fixture();
  const r = await compactPalace(dir, 0, '/nonexistent-python');
  assert.strictEqual(r.ran, false);
});

test('compaction does not block the caller thread', skip, async () => {
  const dir = fixture();
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  const p = compactPalace(dir, 0);
  assert.ok(p instanceof Promise);
  await p;
  clearInterval(timer);
  assert.ok(ticks > 0, 'event loop ran during compaction');
});

test('the mine loop awaits the async compaction and the module has no sync sqlite', () => {
  const memory = fs.readFileSync(path.join(__dirname, '..', 'src/main/memory.ts'), 'utf8');
  assert.match(memory, /await compactPalaceIfDue\(/);
  const compact = fs.readFileSync(path.join(__dirname, '..', 'src/main/palaceCompact.ts'), 'utf8');
  assert.doesNotMatch(compact, /better-sqlite3/);
});

const HOUR = 3600 * 1000;
function homeWithRecord(content) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-home-'));
  if (content !== undefined) fs.writeFileSync(path.join(home, COMPACT_RECORD_FILE), content);
  return home;
}
const fakeCompact = (ran) => { const calls = []; const fn = async (d) => { calls.push(d); return { ran, before: 1, after: 1 }; }; fn.calls = calls; return fn; };

test('a compaction recorded 1 h ago skips this launch', async () => {
  const now = Date.now();
  const home = homeWithRecord(JSON.stringify({ lastCompactMs: now - HOUR }));
  const c = fakeCompact(true);
  assert.strictEqual(await compactPalaceIfDue(home, now, c), null);
  assert.strictEqual(c.calls.length, 0);
});

test('a compaction recorded 25 h ago runs and rewrites the record', async () => {
  const now = Date.now();
  const home = homeWithRecord(JSON.stringify({ lastCompactMs: now - 25 * HOUR }));
  const c = fakeCompact(true);
  await compactPalaceIfDue(home, now, c);
  assert.strictEqual(c.calls.length, 1);
  assert.strictEqual(readLastCompactMs(home), now);
});

test('a missing or corrupt record runs once and rewrites it', async () => {
  for (const content of [undefined, '{not json', '{"lastCompactMs":"x"}']) {
    const now = Date.now();
    const home = homeWithRecord(content);
    const c = fakeCompact(true);
    await compactPalaceIfDue(home, now, c);
    assert.strictEqual(c.calls.length, 1);
    assert.strictEqual(readLastCompactMs(home), now);
    assert.strictEqual(await compactPalaceIfDue(home, now + HOUR, c), null);
  }
});

test('a future-dated record (clock rollback) is due and gets rewritten', async () => {
  const now = Date.now();
  const home = homeWithRecord(JSON.stringify({ lastCompactMs: now + 5 * HOUR }));
  const c = fakeCompact(true);
  await compactPalaceIfDue(home, now, c);
  assert.strictEqual(c.calls.length, 1);
  assert.strictEqual(readLastCompactMs(home), now);
});

test('the in-session compaction gate opens after an interval or a clock rollback', () => {
  const now = Date.now();
  assert.strictEqual(compactIntervalElapsed(now, 0), true, 'no attempt this run');
  assert.strictEqual(compactIntervalElapsed(now, now - HOUR), false, 'attempted 1 h ago');
  assert.strictEqual(compactIntervalElapsed(now, now - COMPACT_INTERVAL_MS), true, 'a full interval ago');
  assert.strictEqual(compactIntervalElapsed(now, now + HOUR), true, 'clock rolled back past the last attempt');
});

test('the mine loop gates compaction with compactIntervalElapsed', () => {
  const memory = fs.readFileSync(path.join(__dirname, '..', 'src/main/memory.ts'), 'utf8');
  assert.match(memory, /compactIntervalElapsed\(nowMs, this\.lastCompactMs\)/);
});

test('a run that did not compact leaves no record', async () => {
  const home = homeWithRecord();
  await compactPalaceIfDue(home, Date.now(), fakeCompact(false));
  assert.strictEqual(readLastCompactMs(home), 0);
});


/** Each due compaction attempt leaves a palace-compact row in the hive log.jsonl, so the
 *  palace's size has a per-day history (camp-palace-regrows-past-cap). */
const MB = 1024 * 1024;
function compactRows(home) {
  const log = path.join(home, 'hive', 'log.jsonl');
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'palace-compact');
}
const sizedCompact = (ran, before, after) => async () => ({ ran, before, after });

test('a compaction logs its before and after sizes to the hive log', async () => {
  const home = homeWithRecord();
  fs.mkdirSync(path.join(home, 'hive'));
  const now = Date.now();
  await compactPalaceIfDue(home, now, sizedCompact(true, 456 * MB, 114 * MB));
  const rows = compactRows(home);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ran, true);
  assert.strictEqual(rows[0].beforeBytes, 456 * MB);
  assert.strictEqual(rows[0].afterBytes, 114 * MB);
  assert.strictEqual(rows[0].ts, now);
});

test('an attempt that did not compact still logs the size it saw', async () => {
  const home = homeWithRecord();
  fs.mkdirSync(path.join(home, 'hive'));
  await compactPalaceIfDue(home, Date.now(), sizedCompact(false, 40 * MB, 40 * MB));
  const rows = compactRows(home);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ran, false);
  assert.strictEqual(rows[0].beforeBytes, 40 * MB);
});

test('a compaction that is not due logs nothing', async () => {
  const now = Date.now();
  const home = homeWithRecord(JSON.stringify({ lastCompactMs: now - HOUR }));
  fs.mkdirSync(path.join(home, 'hive'));
  await compactPalaceIfDue(home, now, sizedCompact(true, 1, 1));
  assert.deepStrictEqual(compactRows(home), []);
});
