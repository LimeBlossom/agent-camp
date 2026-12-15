'use strict';

/**
 * Card 5368: done cards move out of hive/tasks.json into hive/tasks-archive.jsonl.
 * Design: hive/research/task-20261212070727-5368/design.md (accepted by Rowlet, card 5379).
 *
 * This file covers the pure planning (src/shared/doneArchivePlan.ts) and the
 * fs-only archive reader shared with child processes (src/shared/doneArchiveRead.ts).
 * Modules load lazily so each case fails on its own until they exist.
 *
 * API the cases pin:
 *   doneArchivePlan.cardClock(card) -> ms: max(doneAt ?? updatedAt ?? createdAt, restoredAt)
 *   doneArchivePlan.planArchiveSweep(tasks, { now, recentDoneHours }) -> { move: string[], pinned: {dependsOn, reviewOf, supersededBy, waitingOn, unseenResult, openAsk, merge} }
 *   doneArchivePlan.mergeLiveAndArchive(live, archivedCards) -> cards: every live card, then archive-only ids (last line per id wins)
 *   doneArchivePlan.canonicalHash(card) -> sha256 hex of key-sorted JSON
 *   doneArchiveRead.ARCHIVE_FILE === 'tasks-archive.jsonl'
 *   doneArchiveRead.readArchive(root) -> Map id -> card (last line wins, an unparseable line is skipped)
 *   doneArchiveRead.findCardById(root, id) -> live card, else archived card, else undefined
 *   doneArchiveRead.doneCardsSince(root, sinceMs) -> done cards whose clock is after sinceMs, live and archived, each id once
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const plan = () => loadTs('src/shared/doneArchivePlan.ts');
const reader = () => loadTs('src/shared/doneArchiveRead.ts');

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const WINDOW = { now: NOW, recentDoneHours: 24 };
const OLD = '2026-12-01T00:00:00.000Z';

const done = (id, extra = {}) => ({ id, title: 'title ' + id, status: 'done', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: OLD, doneAt: OLD, ...extra });
const open = (id, extra = {}) => ({ id, title: 'title ' + id, status: 'todo', createdAt: OLD, ...extra });

// A memory reader stands in for the disk: each hive is a fake root whose two files live in this map.
const MEM = new Map();
let rootSeq = 0;
const rd = (p) => { if (!MEM.has(p)) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' }); return MEM.get(p); };
function hiveDir(_t, live, archiveLines) {
  const root = '/fake-hive-5368-' + rootSeq++;
  MEM.set(root + '/tasks.json', JSON.stringify({ tasks: live }));
  if (archiveLines !== undefined) MEM.set(root + '/tasks-archive.jsonl', archiveLines);
  return root;
}
const line = (card) => JSON.stringify({ ...card, archivedAt: '2026-12-10T00:00:00.000Z' }) + '\n';

// ── when a card moves ────────────────────────────────────────────────────────

test('open cards never move, a done card inside the window stays, an older unpinned done card moves', () => {
  const tasks = [
    open('o-todo'), open('o-doing', { status: 'doing' }), open('o-blocked', { status: 'blocked' }),
    done('d-recent', { doneAt: new Date(NOW - 2 * HOUR).toISOString() }),
    done('d-old')
  ];
  const { move } = plan().planArchiveSweep(tasks, WINDOW);
  assert.deepEqual(move, ['d-old']);
});

test('the card clock is max(doneAt ?? updatedAt ?? createdAt, restoredAt)', () => {
  const { cardClock } = plan();
  assert.equal(cardClock(done('a')), Date.parse(OLD));
  assert.equal(cardClock({ id: 'b', status: 'done', updatedAt: OLD }), Date.parse(OLD));
  assert.equal(cardClock({ id: 'c', status: 'done', createdAt: OLD }), Date.parse(OLD));
  const restored = new Date(NOW - HOUR).toISOString();
  assert.equal(cardClock(done('d', { restoredAt: restored })), Date.parse(restored));
  assert.equal(cardClock({ id: 'e', status: 'done', updatedAt: OLD, restoredAt: restored }), Date.parse(restored));
});

test('a restored card waits a full window before it can move again, with or without doneAt', () => {
  const restoredAt = new Date(NOW - 2 * HOUR).toISOString();
  const tasks = [done('with-done', { restoredAt }), { id: 'no-done', status: 'done', updatedAt: OLD, restoredAt }];
  assert.deepEqual(plan().planArchiveSweep(tasks, WINDOW).move, []);
  assert.deepEqual(plan().planArchiveSweep(tasks, { ...WINDOW, now: NOW + 23 * HOUR }).move.sort(), ['no-done', 'with-done']);
});

test('an open card pins a done card it names in dependsOn, reviewOf.card, supersededBy or waitingOn card; related does not', () => {
  const tasks = [
    done('dep'), done('rev'), done('sup'), done('wait'), done('rel'), done('free'),
    open('o1', { dependsOn: ['dep'], related: ['rel'] }),
    open('o2', { reviewOf: { card: 'rev', round: 1, findings: [] } }),
    open('o3', { supersededBy: 'sup' }),
    open('o4', { waitingOn: { kind: 'card', id: 'wait' } }),
    // a done card naming another does not pin it
    done('d-namer', { dependsOn: ['free'] })
  ];
  const { move, pinned } = plan().planArchiveSweep(tasks, WINDOW);
  assert.deepEqual(move.sort(), ['d-namer', 'free', 'rel']);
  assert.equal(pinned.dependsOn, 1);
  assert.equal(pinned.reviewOf, 1);
  assert.equal(pinned.supersededBy, 1);
  assert.equal(pinned.waitingOn, 1);
});

test('an unseen result, an open ask and an unsettled merge each pin a done card', () => {
  const tasks = [
    done('unseen', { results: [{ text: 'r', label: 'answer', at: OLD }] }),
    done('seen', { results: [{ text: 'r', label: 'answer', at: OLD, seenAt: OLD }] }),
    done('ask', { humanQA: [{ q: 'Which branch?', askedAt: OLD }] }),
    done('answered', { humanQA: [{ q: 'Which branch?', askedAt: OLD, a: 'main' }] }),
    done('held', { closeHeld: 'suite red' })
  ];
  const { move, pinned } = plan().planArchiveSweep(tasks, WINDOW);
  assert.deepEqual(move.sort(), ['answered', 'seen']);
  assert.equal(pinned.unseenResult, 1);
  assert.equal(pinned.openAsk, 1);
  assert.equal(pinned.merge, 1);
});

// ── one count rule ───────────────────────────────────────────────────────────

test('mergeLiveAndArchive counts a card in both files once, live copy first and winning', () => {
  const live = [open('both', { title: 'live copy' }), done('live-only')];
  const archived = [done('both', { title: 'stale archived copy' }), done('arch-only', { title: 'first' }), done('arch-only', { title: 'last line' })];
  const merged = plan().mergeLiveAndArchive(live, archived);
  assert.deepEqual(merged.map((c) => c.id), ['both', 'live-only', 'arch-only']);
  assert.equal(merged[0].title, 'live copy');
  assert.equal(merged[2].title, 'last line');
});

test('canonicalHash ignores key order and changes when a field changes', () => {
  const { canonicalHash } = plan();
  const a = { id: 'x', status: 'done', notes: 'n', nested: { b: 1, a: 2 } };
  const b = { nested: { a: 2, b: 1 }, notes: 'n', status: 'done', id: 'x' };
  assert.match(canonicalHash(a), /^[0-9a-f]{64}$/);
  assert.equal(canonicalHash(a), canonicalHash(b));
  assert.notEqual(canonicalHash(a), canonicalHash({ ...a, status: 'todo' }));
});

// ── the shared fs-only reader (hive-card, standupScan child, tools) ─────────

test('readArchive keeps the last line per id and skips a torn final line', (t) => {
  const root = hiveDir(t, [], line(done('a', { title: 'old' })) + line(done('b')) + line(done('a', { title: 'new' })) + '{"id":"torn","sta');
  const { readArchive, ARCHIVE_FILE } = reader();
  assert.equal(ARCHIVE_FILE, 'tasks-archive.jsonl');
  const map = readArchive(root, rd);
  assert.deepEqual([...map.keys()].sort(), ['a', 'b']);
  assert.equal(map.get('a').title, 'new');
});

test('readArchive on a hive with no archive file is empty', (t) => {
  const root = hiveDir(t, [done('a')]);
  assert.equal(reader().readArchive(root, rd).size, 0);
});

test('findCardById prefers the live card and falls back to the archive', (t) => {
  const root = hiveDir(t, [open('shared', { title: 'live' })], line(done('shared', { title: 'archived' })) + line(done('gone')));
  const { findCardById } = reader();
  assert.equal(findCardById(root, 'shared', rd).title, 'live');
  assert.equal(findCardById(root, 'gone', rd).status, 'done');
  assert.equal(findCardById(root, 'nope', rd), undefined);
});

test('doneCardsSince (standup child) returns a card archived after the since-time once, and skips older ones', (t) => {
  const since = Date.parse('2026-12-05T00:00:00.000Z');
  const after = '2026-12-06T00:00:00.000Z';
  const root = hiveDir(t,
    [done('live-recent', { doneAt: after }), done('in-both', { doneAt: after })],
    line(done('archived-recent', { doneAt: after })) + line(done('in-both', { doneAt: after })) + line(done('archived-old')));
  const ids = reader().doneCardsSince(root, since, rd).map((c) => c.id).sort();
  assert.deepEqual(ids, ['archived-recent', 'in-both', 'live-recent']);
});
