'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { mergeProgressSnapshot, expectedRunMs, medianMs, MERGE_ESTIMATE_SAMPLES, MERGE_STARVATION_WARN_MARGIN } = loadTs('src/shared/mergeProgress.ts');
const { SUITE_JOB_PASSED_OVER_MAX, CAMP_BATCH_RUNS_MAX } = loadTs('src/main/hiveTypes.ts');

const MIN = 60_000;
const NOW = 1_000_000_000;
const run = (lane, minutes, extra = {}) => ({ lane, durationMs: minutes * MIN, outcome: 'ran', ...extra });
const snap = (over) => mergeProgressSnapshot({ running: [], queued: [], finished: [], nowMs: NOW, passedOverMax: SUITE_JOB_PASSED_OVER_MAX, batchRunsMax: CAMP_BATCH_RUNS_MAX, ...over });

test('median of an odd and an even count, none for empty', () => {
  assert.equal(medianMs([5, 1, 3]), 3);
  assert.equal(medianMs([1, 2, 3, 10]), 2.5);
  assert.equal(medianMs([]), null);
});

test('the estimate skips early conflict exits, merge-review jobs, non-runs and other lanes', () => {
  const finished = [
    run('camp', 7), run('camp', 1, { early: 'conflict' }), run('camp', 1, { job: 'merge-review' }),
    run('camp', 1, { outcome: 'reused-green-evidence' }), run('camp', 1, { outcome: 'timeout' }), run('gt', 90), { durationMs: 5 * MIN, outcome: 'ran' }
  ];
  assert.equal(expectedRunMs(finished, 'camp'), 7 * MIN);
  assert.equal(expectedRunMs(finished, 'gt'), 90 * MIN);
});

test('the estimate counts one suite run: a reused batch verdict and a bisect are left out, an older row without a count is kept', () => {
  const finished = [run('camp', 3, { suiteRuns: 1 }), run('camp', 0.01, { suiteRuns: 0 }), run('camp', 0.01, { suiteRuns: 0 }), run('camp', 34, { suiteRuns: 12 }), run('camp', 3)];
  assert.equal(expectedRunMs(finished, 'camp'), 3 * MIN);
});

test('a bisecting batch measures its bar against the current run and names it, with the total beside', () => {
  const s = snap({ running: [{ lane: 'camp', branch: 'w/a', startedAtMs: NOW - 31 * MIN, cards: 16, runs: 7, runStartedAtMs: NOW - 2 * MIN }], finished: [run('camp', 3, { suiteRuns: 1 })] });
  const l = s.lanes[0];
  assert.deepEqual([l.run, l.runsMax, l.runElapsedMin, l.elapsedMin, l.expectedMin, l.overrun], [7, CAMP_BATCH_RUNS_MAX, 2, 31, 3, false]);
  assert.equal(l.fraction, 2 / 3);
});

test('a single-card job or a batch before its first run shows no run count', () => {
  const one = snap({ running: [{ lane: 'camp', branch: 'w/a', startedAtMs: NOW - 4 * MIN, cards: 1, runs: 1, runStartedAtMs: NOW - 3 * MIN }], finished: [run('camp', 3)] }).lanes[0];
  assert.deepEqual([one.run, one.runsMax, one.runElapsedMin, one.elapsedMin, one.overrun], [null, null, null, 4, true]);
  const early = snap({ running: [{ lane: 'camp', branch: 'w/a', startedAtMs: NOW - 1 * MIN, cards: 5, runs: 0 }] }).lanes[0];
  assert.equal(early.run, null);
});

test('the estimate uses only the newest MERGE_ESTIMATE_SAMPLES runs', () => {
  const old = Array.from({ length: 5 }, () => run('camp', 100));
  const recent = Array.from({ length: MERGE_ESTIMATE_SAMPLES }, () => run('camp', 4));
  assert.equal(expectedRunMs([...old, ...recent], 'camp'), 4 * MIN);
});

test('a running lane reports cards, elapsed and expected minutes and a fraction', () => {
  const s = snap({ running: [{ lane: 'camp', branch: 'w/a', startedAtMs: NOW - 4 * MIN, cards: 6 }], finished: [run('camp', 6), run('camp', 8)] });
  assert.equal(s.lanes.length, 1);
  const l = s.lanes[0];
  assert.deepEqual([l.lane, l.running, l.cards, l.elapsedMin, l.expectedMin, l.overrun], ['camp', true, 6, 4, 7, false]);
  assert.equal(l.fraction, (4 * MIN) / (7 * MIN));
});

test('past the estimate the bar stays full and flags the overrun', () => {
  const s = snap({ running: [{ lane: 'gt', branch: 'w/g', startedAtMs: NOW - 95 * MIN, cards: 1 }], finished: [run('gt', 90)] });
  const l = s.lanes[0];
  assert.deepEqual([l.fraction, l.overrun, l.elapsedMin, l.expectedMin], [1, true, 95, 90]);
});

test('with no history the bar is indeterminate and only elapsed time is known', () => {
  const s = snap({ running: [{ lane: 'camp', branch: 'w/a', startedAtMs: NOW - 3 * MIN, cards: 2 }] });
  const l = s.lanes[0];
  assert.deepEqual([l.fraction, l.expectedMin, l.overrun, l.elapsedMin], [null, null, false, 3]);
});

test('an idle lane with a queue is listed idle; an idle empty lane is omitted', () => {
  const s = snap({ queued: [{ lane: 'gt', branch: 'w/q', cardId: '77' }] });
  assert.equal(s.lanes.length, 1);
  assert.deepEqual([s.lanes[0].lane, s.lanes[0].running, s.lanes[0].cards, s.lanes[0].fraction], ['gt', false, 0, null]);
  assert.equal(snap({}).lanes.length, 0);
});

test('queue chips keep order, name the card, and mark a job near the starvation limit', () => {
  const near = SUITE_JOB_PASSED_OVER_MAX - MERGE_STARVATION_WARN_MARGIN;
  const s = snap({ queued: [
    { lane: 'camp', branch: 'w/old', cardId: '10', passedOver: near },
    { lane: 'camp', branch: 'w/mid', passedOver: near - 1 },
    { lane: 'camp', branch: 'w/new', cardId: '12' },
    { lane: 'gt', branch: 'w/other', cardId: '99' }
  ] });
  const camp = s.lanes.find((l) => l.lane === 'camp');
  assert.deepEqual(camp.queue.map((c) => [c.id, c.nearStarved]), [['10', true], ['w/mid', false], ['12', false]]);
  assert.equal(s.lanes.find((l) => l.lane === 'gt').queue.length, 1);
});

test('two Camp suites at once: the older one is the lane progress', () => {
  const s = snap({ running: [
    { lane: 'camp', branch: 'w/new', startedAtMs: NOW - 1 * MIN, cards: 1 },
    { lane: 'camp', branch: 'w/old', startedAtMs: NOW - 5 * MIN, cards: 4 }
  ] });
  assert.deepEqual([s.lanes[0].cards, s.lanes[0].elapsedMin], [4, 5]);
});
