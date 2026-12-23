'use strict';
// A batch member whose job rebased its branch goes to review: the review hold keeps the lane until it lands. The tip
// the job left is not a worker's new head, so the sweep must not release the hold as head-moved.
const test = require('node:test');
const assert = require('node:assert/strict');
const { until, floor } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

async function passes(f, n) { for (let i = 0; i < n; i++) { f.sweep(); await f.hive.routeSettled(); } }

test('the job rebasing the branch keeps the review hold', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  f.commitOn('master', 'moved-first.txt');
  const queued = f.tip('w/a');
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  assert.notEqual(f.tip('w/a'), queued, 'the job rebased w/a onto the moved master');
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  assert.equal(f.kinds('suite-lane-review-hold')[0].head, f.tip('w/a'), 'the hold records the tip the job left');
  await passes(f, 4);
  assert.deepEqual(f.kinds('suite-lane-review-hold-released').map((e) => e.reason), []);
  assert.equal(await f.laneHeld(), 'pending');
  assert.equal(f.started('w/b'), 0, 'w/b must not read the target before w/a lands');
});

test('a worker head after the job rebase still releases the review hold', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  f.commitOn('master', 'moved-first.txt');
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  f.commitOn('w/a', 'worker-rework.txt');
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').some((e) => e.reason === 'head-moved'));
});
