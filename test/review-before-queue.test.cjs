'use strict';

// Lime, 2026-12-23: a done enters the merge queue only after its review. These pin the order of the steps, from Camp's
// own log: work that waits on a review has no suite-queued row.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { floor, quiet, commit, git, BRANCH, ID, TARGET } = require('../test-support/reviewer-closeout-2441-fixture.cjs');

const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
const BLOCKING = { ...CLEAN, blocking: [{ id: 'f1', text: 'feature.txt loses the first line' }] };
const SMALL = { lane: 'small' };

/** The floor with its log rows kept in order and its merge reviews counted; `gate` holds each review until released. */
async function logged(t, opts = {}) {
  const f = await floor(t, opts);
  f.rows = [];
  const append = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (row) => { f.rows.push(row); return append(row); };
  f.kinds = (...kinds) => f.rows.filter((r) => kinds.includes(r.kind)).map((r) => r.kind);
  f.reviews = [];
  f.hive.setMergeReviewer({ reviewBranch: async (o) => { f.reviews.push(o.head); if (opts.gate) await opts.gate.promise; return f.state.rev; } });
  return f;
}
const gate = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };

test('a done bound for the reviewer is not queued until the reviewer accepts it, then runs the suite once and lands', async (t) => {
  const f = await logged(t);
  f.done();
  await f.waitReview();
  await quiet(f);
  assert.deepEqual(f.kinds('suite-queued', 'suite-started'), [], 'nothing queued before the review');
  assert.equal(f.tip(), f.base);
  f.report(f.accept());
  await f.settled(() => f.card().status === 'done' && f.tip() !== f.base);
  await quiet(f);
  const queued = f.rows.filter((r) => r.kind === 'suite-queued');
  assert.deepEqual(queued.map((r) => r.cleared), ['reviewer'], 'queued once, on the accept');
  assert.equal(f.reviews.length, 1, 'one merge review for the head');
});

test('a done whose merge review blocks goes back to its worker without ever being queued', async (t) => {
  const f = await logged(t, { rev: BLOCKING });
  f.done();
  await f.settled(() => !!f.card().sentBackHead);
  await quiet(f);
  assert.deepEqual(f.kinds('suite-queued', 'suite-started'), []);
  assert.equal(f.openReview(), undefined);
  assert.equal(f.tip(), f.base);
});

test('a small card with no reviewer is merge-reviewed first, then queued, and is not reviewed again in the lane', async (t) => {
  const f = await logged(t, { card: SMALL });
  f.done();
  await f.settled(() => f.tip() !== f.base);
  await quiet(f);
  assert.deepEqual(f.kinds('queue-review-started', 'queue-review-finished', 'suite-queued').slice(0, 3).sort(), ['queue-review-finished', 'queue-review-started', 'suite-queued']);
  assert.equal(f.kinds('queue-review-started', 'suite-queued')[0], 'queue-review-started');
  assert.deepEqual(f.rows.filter((r) => r.kind === 'suite-queued').map((r) => r.cleared), ['merge-review']);
  assert.equal(f.reviews.length, 1);
});

test('a small card whose merge review blocks is sent back and never queued', async (t) => {
  const f = await logged(t, { card: SMALL, rev: BLOCKING });
  f.done();
  await f.settled(() => !!f.card().sentBackHead);
  await quiet(f);
  assert.deepEqual(f.kinds('suite-queued'), []);
  const outbox = path.join(f.home, 'hive', 'agents', 'w1', 'outbox');
  assert.deepEqual(fs.readdirSync(outbox).filter((x) => x.endsWith('.json')), [], 'the done left the outbox');
});

test('a commit pushed while the small card is under review is reviewed too before it queues', async (t) => {
  const held = gate();
  const f = await logged(t, { card: SMALL, gate: held });
  f.done();
  await f.settled(() => f.reviews.length === 1);
  commit(f.wt, 'later.txt', 'later\n');
  const moved = f.head();
  held.release();
  await f.settled(() => f.tip() !== f.base);
  await quiet(f);
  assert.ok(f.reviews.includes(moved), 'the new head was reviewed');
  assert.equal(git('-C', f.repo, 'rev-parse', TARGET + ':later.txt').length, 40);
});

test('a Boss close while the review runs drops that review and queues its own suite', async (t) => {
  const held = gate();
  const f = await logged(t, { gate: held });
  f.done();
  await f.settled(() => f.reviews.length === 1);
  const plan = { repo: f.repo, base: f.base, candidate: f.head(), target: TARGET, branch: BRANCH };
  assert.equal(f.hive.clearForQueue(plan, ID, true), null, 'a review-bound done has no clearance');
  assert.equal(f.hive.clearForBossClose(plan).cleared, 'boss-close');
  held.release();
  await quiet(f);
  await f.settled(() => f.kinds('queue-review-finished').length === 1);
  assert.equal(f.rows.find((r) => r.kind === 'queue-review-finished').outcome, 'abandoned');
  assert.equal(f.openReview(), undefined);
});
