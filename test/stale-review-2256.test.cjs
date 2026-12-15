'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { migrateBlockedCards, computeWaitingOn } = loadTs('src/main/autoUnblockDependents.ts');
const { takeNewStaleReviews, staleReviewWaits, STALE_REVIEW_REPEAT_HOURS, STALE_REVIEW_SEEN_FILE } = loadTs('src/main/staleReviewWaits.ts');

const NOW = Date.parse('2026-12-07T20:00:00.000Z');
const H = 3_600_000;
const ago = (h) => new Date(NOW - h * H).toISOString();

test('migration types each legacy shape; none stays blocked or untyped', () => {
  const tasks = [
    { id: 'merge-note', status: 'blocked', notes: 'awaiting boss merge', updatedAt: ago(48) },
    { id: 'merged', status: 'blocked', merges: [{ sha: 'a' }], updatedAt: ago(24) },
    { id: 'tests-ready', status: 'blocked', testsReady: { head: 'abc' } },
    { id: 'mystery', status: 'blocked' },
    { id: 'parked', status: 'blocked', parkedFrom: 'doing', parkedAt: ago(1) },
    { id: 'already', status: 'blocked', humanQA: [{ q: 'x?' }] },
  ];
  const out = migrateBlockedCards(tasks, new Date(NOW).toISOString());
  for (const c of out) {
    assert.notEqual(c.status, 'blocked', c.id);
    assert.ok(computeWaitingOn(c, out).length > 0, `${c.id} has a typed wait`);
  }
  assert.equal(out[0].review.requestedAt, ago(48), 'review age is the card age, not migration time');
  assert.equal(out[2].review.head, 'abc');
  assert.ok(out[3].bossTriage);
  assert.equal(out[4].status, 'doing');
});

test('stale review waits: only older than 12h, never done', () => {
  const tasks = [
    { id: 'old', status: 'todo', review: { requestedAt: ago(13) } },
    { id: 'new', status: 'todo', review: { requestedAt: ago(11) } },
    { id: 'done', status: 'done', review: { requestedAt: ago(99) } },
    { id: 'none', status: 'todo' },
  ];
  assert.deepEqual(Object.keys(staleReviewWaits(tasks, NOW)), ['old']);
});

test('a stale review is not repeated on every beat, but is again after the repeat interval', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-'));
  const tasks = [{ id: 'a', status: 'todo', review: { requestedAt: ago(20) } }, { id: 'b', status: 'todo', review: { requestedAt: ago(30) } }];
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW).sort(), ['a', 'b']);
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW + H), []);
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW + 5 * H), []);
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW + STALE_REVIEW_REPEAT_HOURS * H).sort(), ['a', 'b'], 'a wait still open after the interval is named again');
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW + (STALE_REVIEW_REPEAT_HOURS + 1) * H), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a seen file from before repeats names its waits again on the first beat', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-'));
  const tasks = [{ id: 'a', status: 'todo', review: { requestedAt: ago(20) } }];
  fs.writeFileSync(path.join(root, STALE_REVIEW_SEEN_FILE), JSON.stringify({ a: ago(20) }));
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW), ['a']);
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW + H), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a review request renewed on a card is named again; a cleared one is forgotten', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-'));
  const tasks = [{ id: 'a', status: 'todo', review: { requestedAt: ago(20) } }, { id: 'b', status: 'todo', review: { requestedAt: ago(30) } }];
  assert.deepEqual(takeNewStaleReviews(root, tasks, NOW).sort(), ['a', 'b']);
  // a new review request on the same card is named again; a cleared one is forgotten
  const again = [{ id: 'a', status: 'todo', review: { requestedAt: ago(-1) } }, { id: 'b', status: 'todo' }];
  assert.deepEqual(takeNewStaleReviews(root, again, NOW + 14 * H), ['a']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('startup migration runs through the hive manager and writes a typed ledger', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  const hiveDir = path.join(dir, 'hive');
  fs.mkdirSync(hiveDir, { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'x', status: 'blocked', notes: 'awaiting boss merge', updatedAt: ago(30) }] }));
  const mgr = new HiveManager(() => dir);
  const r = mgr.migrateBlockedCardsToWaitingOn(new Date(NOW).toISOString());
  assert.deepEqual(r.migrated, ['x']);
  const t = JSON.parse(fs.readFileSync(path.join(hiveDir, 'tasks.json'), 'utf8')).tasks[0];
  assert.equal(t.status, 'todo');
  assert.equal(t.review.requestedAt, ago(30));
});
