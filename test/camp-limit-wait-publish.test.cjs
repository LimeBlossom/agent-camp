'use strict';

// 11-26 20:20Z: the boss was held at the claude limit, main cleared the hold when
// capacity came back, but the renderer never heard, so deliveryHeldByLimit kept every
// queued message (14 inbox nudges, the resume prompt) out of an idle terminal for 5 h.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { LimitWaitTable } = loadTs('src/main/limitWaitTable.ts');
const { deliveryHeldByLimit } = loadTs('src/shared/limitHold.ts');
const { QUEUE_HOLDS, queueHoldKey } = loadTs('src/shared/queueHold.ts');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function rendererSide() {
  const seen = { waits: {}, pushes: 0 };
  const table = new LimitWaitTable((waits) => { seen.waits = waits; seen.pushes++; });
  return { table, seen };
}

test('limit hold, then capacity-restored release mid-iteration: the renderer stops holding the boss', () => {
  const { table, seen } = rendererSide();
  const resetAtMs = Date.parse('2026-11-26T20:20:00.000Z');
  table.set('god', { provider: 'claude', engine: 'claude', refused: false, resetAtMs, resumeAtMs: resetAtMs + 15_000 });
  table.set('worker-astra3', { provider: 'claude', engine: 'claude', refused: false, resetAtMs });
  assert.equal(deliveryHeldByLimit(seen.waits, 'god', false), true, 'held while the limit is spent');
  assert.deepEqual(seen.waits.god, { provider: 'claude', resetAtMs });

  // Same shape as limitBeat's capacity-restored loop: flag, then delete while iterating.
  for (const [id, w] of table) {
    w.capacityRestored = true;
    table.delete(id);
  }
  assert.deepEqual(seen.waits, {});
  assert.equal(deliveryHeldByLimit(seen.waits, 'god', false), false, 'an idle boss with pending inbox is deliverable again');
});

test('the renderer is told only when what it sees changes', () => {
  const { table, seen } = rendererSide();
  table.set('god', { provider: 'claude', engine: 'claude', refused: false, atMs: 1 });
  const after = seen.pushes;
  table.set('god', { provider: 'claude', engine: 'claude', refused: true, atMs: 2 });
  assert.equal(seen.pushes, after, 'refused/atMs are main-only fields');
  table.delete('nobody');
  assert.equal(seen.pushes, after);
  table.clear();
  assert.deepEqual(seen.waits, {});
});

test('main keeps limitWaits in the publishing table, with no hand-rolled push left to forget', () => {
  const src = indexSource();
  assert.match(src, /limitWaits = new LimitWaitTable/);
  assert.doesNotMatch(src, /pushLimitWaits\(/, 'every change publishes itself; a manual push is the bug class');
  const sends = src.match(/send\('hive:limitWaits'/g) ?? [];
  assert.equal(sends.length, 1, 'only the table publisher sends the limit-wait snapshot');
  assert.match(src, /new LimitWaitTable<[^\n]*\n\s*try \{ liveWebContents\(\)\?\.send\('hive:limitWaits'/);
});

test('every queue hold has its own label, so the composer never says "sending" while a gate holds', () => {
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'));
  for (const hold of QUEUE_HOLDS) {
    const key = queueHoldKey(hold);
    const [ns, leaf] = key.split('.');
    assert.equal(typeof en[ns]?.[leaf], 'string', `${hold} -> ${key} missing from en.json`);
  }
  assert.ok(QUEUE_HOLDS.includes('limit'));
  assert.ok(QUEUE_HOLDS.includes('bossBatch'));
});
