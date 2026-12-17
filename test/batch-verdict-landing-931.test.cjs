'use strict';

// Card task-20261214013047-931: a done a batch gate accepted merges on that verdict instead of running a second full
// suite from the back of the queue. Real git, real HiveManager, no routing child. Each test title carries the Test text
// of one design row (design rev 9).
//
// Contract these tests pin (the implement step adds it):
// - queueCampSuite(plan, isCurrent, onResult, workerIdle, meta, onGateFailure): meta may carry {cardId, full,
//   replay}. onResult may return a promise; run() holds its lane on it (as holdSuiteLaneFor does) so the next job does
//   not read the target until it settles.
// - suiteLandingWait(full, ctx) -> Promise, ctx {gtLane, repo, target, branch, cardId, head}; suiteLandingWaits: Map.
//   settleSuiteLanding(full, outcome), outcome one of merged | declined | failed | held-for-boss | reviewer |
//   review-deferred | requeued | gate-held | gate-dropped | infra-unknown | file-gone. Bound: campSuiteJobBoundMs,
//   logs suite-lane-hold-expired {full}. A new wait for the same full settles the old one.
// - reviewer | review-deferred while batchLandingOrder.get(gtLane) is non-empty moves the hold to batchReviewHolds
//   (key `${cardId}\0${branch}`), logs suite-lane-review-hold {id, branch, head}; every release logs
//   suite-lane-review-hold-released {id, reason}; bound batchReviewHoldMs (BATCH_REVIEW_HOLD_MS) logs
//   suite-lane-review-hold-expired. A later queueCampSuite for the same card and branch releases it.
// - clearBranchQueueState(branch, cardId, reason) logs suite-queue-state-dropped {branch, card, reason}. The end of
//   routeOnce sweeps: vanished outbox files (file-gone), closed / reassigned / escalated cards, closed review cards with
//   no review-accepted replay file, moved review-hold heads.
// - campSuiteSeqByBranch: Map `${repo}\0${target}\0${branch}` -> {seq, cardId, head}; suite-queued `position` is the seq.
// - gtBatchExpect: Map `${lane}\0${repo}\0${branch}` (lane 'camp' or 'gt') -> {tip, base, priorTips, batch, accepted}. A covered done
//   that misses its verdict logs camp-batch-verdict-missed / gt-batch-verdict-missed {branch, reason}.
// - saveGreenSuite also writes suite-green.json row `${repo}\0${base}\0${head}` -> {line, candidate, branch, cardId,
//   assignee, tier}. A done whose branch tip and target tip match a row merges with no suite job (suite-lane-held
//   {id, branch, via: 'saved-green'}); a failed check logs suite-green-head-skipped {branch, reason}.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sleep, until, cardOf, floor, greenInReview, batchOfThree, reviewHeld, case1, savedGreenReplay, case2, case4, aThenD, case6, case7, case8 } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

test('declined done releases the suite lane', case1('declined'));

test('gate-held done releases the suite lane (gate-held and gate-dropped)', async (t) => {
  for (const outcome of ['gate-held', 'gate-dropped']) {
    const f = await batchOfThree(t);
    f.settle('w/a', outcome);
    await until(() => f.started('w/b') === 1);
  }
});

test('restarted Camp starts with no lane hold', async (t) => {
  const f = await batchOfThree(t);
  const g = f.restart();
  assert.equal(g.hive.suiteLandingWaits.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
});

test('gt lane holds until its merge lands', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  await sleep(80);
  assert.equal(f.started('w/b'), 0);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.equal(f.kinds('gt-batch-verdict-used').length, 1);
});

test('saved green merge holds the suite lane until it lands', async (t) => {
  const f = await savedGreenReplay(t);
  await sleep(80);
  assert.equal(f.gates.length, f.gatesBefore, 'no second suite for the replay');
  assert.equal(f.started('w/b'), 0, 'w/b waits for the replay to land');
  f.merge('w/a');
  await until(() => f.started('w/b') === 1);
});

test('saved green decline releases the suite lane', case2('declined'));

test('saved green gate-dropped releases the suite lane', case2('gate-dropped'));

test('saved green vanished done releases the suite lane', async (t) => {
  const f = await savedGreenReplay(t);
  fs.rmSync(f.fulls['w/a']);
  f.sweep();
  await until(() => f.started('w/b') === 1);
});

test('restarted Camp holds no saved green lane', async (t) => {
  const f = await savedGreenReplay(t);
  const g = f.restart();
  assert.equal(g.hive.suiteLandingWaits.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
});

test('saved green reviewer-routed moves to a review hold', async (t) => {
  const f = await savedGreenReplay(t);
  f.hive.batchLandingOrder.set(false, ['w/b']);
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  await sleep(50);
  assert.equal(f.started('w/b'), 0, 'the lane is now held by the review hold');
  f.queue('w/a', { replay: true }); // the accept replays: same card and branch settles the review hold
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
});

test('closed review releases the review hold', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.sweep();
  await sleep(50);
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 0, 'open review: the hold stays');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  await until(() => f.started('w/b') === 1);
});

test('restart replay runs without a review hold', async (t) => {
  const f = await reviewHeld(t);
  const g = f.restart();
  assert.equal(g.hive.batchReviewHolds.size, 0);
  g.queue('w/a', { replay: true, wait: false });
  g.queue('w/b', { wait: false });
  await until(() => g.started('w/b') === 1 || g.results['w/b']);
});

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

test('gt lane reads only its own expectation', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  f.hive.gtBatchExpect.set(`camp\0${f.repo}\0w/b`, { tip: 'f'.repeat(40), base: 'f'.repeat(40), priorTips: [] });
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), ['w/b:head-not-merged']);
  assert.deepEqual(f.missed(), []);
});

test('gt lane logs gt-batch-verdict-missed', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.equal(f.kinds('gt-batch-verdict-missed').length, 1);
  assert.equal(f.kinds('camp-batch-verdict-missed').length, 0);
});

test('later batch replaces the expectation', async (t) => {
  const f = await batchOfThree(t);
  const first = f.expect('w/c');
  assert.ok(first);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  const second = f.expect('w/c');
  assert.notDeepEqual(second, first, 'w/b ran its own batch over w/b and w/c');
  f.settle('w/b', 'declined');
  await until(() => f.results['w/c']);
  assert.deepEqual(f.missed().filter((m) => m.startsWith('w/c:')), ['w/c:head-not-merged']);
});

test('review-deferred done keeps its expectation', case8('review-deferred', true));

test('re-queued done logs base-moved from its kept expectation', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.commitOn('master', 'raced-in.txt'); // the target moved at merge time
  f.settle('w/b', 'requeued');
  assert.ok(f.expect('w/b'), 'kept across the re-queue');
  f.queue('w/b', { full: f.fulls['w/b'] });
  await until(() => f.missed().length === 1);
  assert.deepEqual(f.missed(), ['w/b:base-moved']);
});

// ---------------------------------------------------------------- gtBatchVerdicts

test('gt batch lane still uses its verdicts', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
  await until(() => f.results['w/a']);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1);
  assert.deepEqual(f.kinds('gt-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c']);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), []);
});

// ---------------------------------------------------------------- re-gate after a broken chain (11:58 pm 2026-12-13 live sequence)

test('verdict miss re-gates only the batch siblings still queued', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c', 'w/d', 'w/y', 'w/z'], { red: ['w-z.txt'] });
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) f.queue(b);
  await until(() => f.results['w/a']);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  // Dones that arrive after the batch ran, one of them red.
  f.queue('w/y');
  f.queue('w/z');
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'declined'); // stopped at its merge review after the batch accepted it
  await until(() => f.results['w/c']);
  assert.deepEqual(f.missed(), ['w/c:head-not-merged']);
  assert.equal(f.gates.length, 2, JSON.stringify(f.gates));
  assert.deepEqual(f.gates[1], ['w-a.txt', 'w-c.txt', 'w-d.txt']);
  assert.equal(f.results['w/c'].result.ok, true);
  f.merge('w/c');
  await until(() => f.results['w/d']);
  assert.equal(f.gates.length, 2, 'w/d lands on the re-gate verdict: ' + JSON.stringify(f.gates));
  assert.ok(f.kinds('camp-batch-verdict-used').some((e) => e.branch === 'w/d' && e.ok));
});

test('a done no batch covered still batches the whole queue', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c'], {});
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-b.txt', 'w-c.txt']]);
});

// Card 826: a saved-green landing moved the target under a running batch gate, so the gate's green head re-queued and
// its batch ran again. The saved-green merge now waits for the suite job in flight in its lane and for that job's landing.
test('saved green merge waits for the suite job in flight before it lands', async (t) => {
  const f = await greenInReview(t);
  let release;
  const gate = new Promise((r) => { release = r; });
  const run = f.hive.campSuiteRunner;
  f.hive.campSuiteRunner = async (plan) => { await gate; return run(plan); };
  t.after(() => release());
  try {
  f.queue('w/b');
  await until(() => f.started('w/b') === 1);
  let landedA = 0;
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.replay', onResult: () => { landedA++; } });
  await until(() => f.kinds('suite-lane-held').length === 1);
  await sleep(150);
  assert.equal(landedA, 0, 'the saved-green merge waits while w/b is under test');
  release();
  await until(() => f.results['w/b']);
  await sleep(100);
  assert.equal(landedA, 0, 'the saved-green merge waits for w/b to land');
  f.merge('w/b');
  await until(() => landedA === 1);
  assert.ok(f.kinds('suite-lane-held-waited').some((e) => e.branch === 'w/a'), 'the wait is logged: ' + JSON.stringify(f.logs.map((e) => e.kind)));
  } catch (error) { release(); throw new Error(error.message + ' logs: ' + JSON.stringify(f.logs.map((e) => `${e.kind} ${e.branch ?? ''}`))); }
});
