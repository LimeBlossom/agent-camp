'use strict';

// Card 2281: readClaudeLimits() records a quota snapshot on every call, and every engine
// reading (the SDK beat's Boss gate twice per beat, the fleet snapshot, wake modes, the
// usage IPC) reaches it. appendClaudeQuotaSnapshot re-read, re-parsed and re-stringified the
// whole 90-day history each time: 77 ms per call on the live 28,537-row file, about 1.1 s per
// 15 s SDK beat. A repeated or new snapshot must not re-read the history this process wrote.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

function snapshot(i, atMs = NOW) {
  return { observedAt: new Date(atMs).toISOString(), source: 'limits.json', response: 'ok', meters: { fiveHour: { percent: i % 100 }, sevenDay: { percent: 40 } } };
}

function historyFile(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-quota-hist-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'claude-quota-history.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function countReads(t, file) {
  const orig = fs.readFileSync;
  let n = 0;
  fs.readFileSync = function (p, ...rest) { if (String(p) === file) n++; return orig.call(this, p, ...rest); };
  t.after(() => { fs.readFileSync = orig; });
  return () => n;
}

const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('the same snapshot recorded again and again reads the history at most once', (t) => {
  const { appendClaudeQuotaSnapshot } = loadTs('src/main/claudeQuotaHistory.ts');
  const old = Array.from({ length: 3000 }, (_, i) => snapshot(i, NOW - DAY_MS + i * 1000));
  const file = historyFile(t, old);
  const reads = countReads(t, file);
  const s = snapshot(7);
  for (let i = 0; i < 200; i++) appendClaudeQuotaSnapshot(file, s, { now: NOW });
  assert.ok(reads() <= 1, `read the history ${reads()} times for 200 identical snapshots`);
  const rows = lines(file);
  assert.equal(rows.length, old.length + 1, 'recorded once');
  assert.deepEqual(rows.at(-1), s);
});

test('new snapshots append in order without re-reading the history', (t) => {
  const { appendClaudeQuotaSnapshot } = loadTs('src/main/claudeQuotaHistory.ts');
  const old = Array.from({ length: 1000 }, (_, i) => snapshot(i, NOW - DAY_MS + i * 1000));
  const file = historyFile(t, old);
  const reads = countReads(t, file);
  const fresh = Array.from({ length: 50 }, (_, i) => snapshot(i, NOW + i * 1000));
  for (const s of fresh) appendClaudeQuotaSnapshot(file, s, { now: NOW + 60_000 });
  assert.ok(reads() <= 1, `read the history ${reads()} times for 50 appends`);
  assert.deepEqual(lines(file), [...old, ...fresh]);
});

test('a row another writer added is still not duplicated', (t) => {
  const { appendClaudeQuotaSnapshot } = loadTs('src/main/claudeQuotaHistory.ts');
  const file = historyFile(t, [snapshot(1, NOW - 5000)]);
  appendClaudeQuotaSnapshot(file, snapshot(2, NOW - 4000), { now: NOW });
  const outside = snapshot(3, NOW - 3000);
  fs.appendFileSync(file, JSON.stringify(outside) + '\n');
  appendClaudeQuotaSnapshot(file, outside, { now: NOW });
  assert.equal(lines(file).filter((r) => JSON.stringify(r) === JSON.stringify(outside)).length, 1);
});

test('rows past the retention window are still dropped', (t) => {
  const { appendClaudeQuotaSnapshot } = loadTs('src/main/claudeQuotaHistory.ts');
  const stale = snapshot(1, NOW - 100 * DAY_MS);
  const kept = snapshot(2, NOW - DAY_MS);
  const file = historyFile(t, [stale, kept]);
  appendClaudeQuotaSnapshot(file, snapshot(3), { now: NOW });
  assert.deepEqual(lines(file), [kept, snapshot(3)]);
});

test('a file without a trailing newline (or with a partial last line from an external writer) never swallows the next row', (t) => {
  const { appendClaudeQuotaSnapshot, readClaudeQuotaHistory } = loadTs('src/main/claudeQuotaHistory.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-quota-hist-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'claude-quota-history.jsonl');
  const first = snapshot(1, NOW - 5000);
  const second = snapshot(2, NOW - 4000);
  // Case 1: valid row missing trailing newline.
  fs.writeFileSync(file, JSON.stringify(first));
  appendClaudeQuotaSnapshot(file, second, { now: NOW });
  assert.deepEqual(readClaudeQuotaHistory(file, { now: NOW }), [first, second]);

  // Case 2: external writer appends a truncated partial line without a trailing newline.
  fs.appendFileSync(file, '{"observedAt":"2026-12-08T11:59:59.000Z","broken');
  const third = snapshot(3, NOW - 3000);
  appendClaudeQuotaSnapshot(file, third, { now: NOW });
  assert.deepEqual(readClaudeQuotaHistory(file, { now: NOW }), [first, second, third]);

  // Case 3: file modified in place without changing size or mtime so the last byte is no longer '\n' (same-stamp race).
  const before = fs.statSync(file);
  const raw = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, raw.slice(0, -1) + ' ');
  fs.utimesSync(file, before.atime, before.mtime);
  const fourth = snapshot(4, NOW - 2000);
  appendClaudeQuotaSnapshot(file, fourth, { now: NOW });
  const all = readClaudeQuotaHistory(file, { now: NOW });
  assert.ok(all.some((r) => JSON.stringify(r) === JSON.stringify(fourth)), 'fourth row must land on its own line');
});
