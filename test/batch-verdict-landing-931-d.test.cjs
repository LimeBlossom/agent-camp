'use strict';

// Split out of test/batch-verdict-landing-931.test.cjs by section (saved green by head, queue place and verdict-miss
// tests): the file hit the gate's 120s per-file cap under load. Test bodies are verbatim; the floor lives in
// test-support/batch-verdict-landing-931-fixture.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { until, cardOf, floor, greenInReview, batchOfThree, savedGreenReplay, case4, aThenD, case6, case7 } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

// ---------------------------------------------------------------- saved green by head

test('replayed done merges on saved green', async (t) => {
  const f = await savedGreenReplay(t);
  await until(() => f.results['w/a']);
  assert.equal(f.gates.length, f.gatesBefore);
  assert.equal(f.results['w/a'].result?.ok, true);
  assert.equal(f.headRows('w/a').length, 1);
});

test('held done drops its head rows', case4('held-for-boss', false));

test('infra-unknown retry keeps its head rows', case4('infra-unknown', true));

test('reviewer-routed done keeps its head rows', case4('reviewer', true));

test('head rows persist and evict with the green file', async (t) => {
  const f = floor(t, ['w/a']);
  const file = path.join(f.home, 'hive', 'suite-green.json');
  const filler = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`old-${i}`, { line: 'x', at: '2026-01-01T00:00:00.000Z' }]));
  fs.writeFileSync(file, JSON.stringify(filler));
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'reviewer');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.keys(rows).length, 500);
  assert.equal('old-0' in rows, false, 'the oldest row fell off');
  const g = f.restart();
  g.queue('w/a', { replay: true, wait: false });
  await until(() => g.kinds('suite-lane-held').length === 1 || g.kinds('suite-green-head-skipped').length > 0);
  assert.equal(g.kinds('suite-lane-held').length, 1, 'the row survived the restart');
});

test('rejected review drops its head rows', async (t) => {
  const f = await greenInReview(t, ['w/a', 'w/b'], { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.sweep();
  assert.equal(f.headRows('w/a').length, 1, 'open review keeps the rows');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  assert.equal(f.headRows('w/a').length, 0);
});

test('reused branch name queues at the back', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'requeued');
  f.queue('w/a', { card: 'card-new-owner' });
  assert.ok(f.queuedAt('w/a')[1] > f.queuedAt('w/d')[0]);
});

test('queue place map evicts the oldest past 500', async (t) => {
  const f = floor(t, ['w/a']);
  for (let i = 0; i < 500; i++) f.hive.campSuiteSeqByBranch.set(`old-${i}`, { seq: i, cardId: 'c', head: 'h' });
  f.queue('w/a', { wait: false });
  assert.equal(f.hive.campSuiteSeqByBranch.size, 500);
  assert.equal(f.hive.campSuiteSeqByBranch.has('old-0'), false);
  assert.ok(f.seq('w/a'));
});

test('restarted Camp requeues at the back', async (t) => {
  const f = await aThenD(t);
  const g = f.restart();
  assert.equal(g.hive.campSuiteSeqByBranch.size, 0);
});

test('reassigned card forgets its queue place', case6({ assignee: 'w2' }, 'reassigned'));

test('escalated card forgets its queue place', case6({ escalation: { reason: 'r', by: 'boss', at: '2026-12-14T00:00:00.000Z', tier: 'top' } }, 'escalated'));

test('gate-held done keeps its queue place', case7('gate-held', true));

test('verdict miss logs with no cached verdicts', async (t) => {
  const f = await batchOfThree(t);
  f.hive.gtBatchVerdicts.clear();
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:head-not-merged']);
});

test('infra-unknown retry logs its verdict miss again', async (t) => {
  const f = await batchOfThree(t);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'infra-unknown');
  f.queue('w/b', { full: f.fulls['w/b'] });
  await until(() => f.missed().filter((m) => m.startsWith('w/b:')).length === 2);
});
