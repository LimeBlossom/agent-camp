'use strict';

// Part 2 of 3 of batch-verdict-landing-931.test.cjs; the contract and shared fixture are in the first part and test-support/batch-verdict-landing-931-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { until, cardOf, floor, batchOfThree, reviewHeld, case1, savedGreenReplay, case2, case3, case4, case5, aThenD, case7, case8 } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

test('held-for-Boss done releases the suite lane', case1('held-for-boss'));

test('failed merge child releases the suite lane', case1('infra-unknown'));

test('merge child settling after the expiry released the lane is a no-op', async (t) => {
  const f = floor(t, []);
  // A manual clock: the expiry fires when this test says so, not when a real 60ms timer wins a race with the event loop.
  const armed = [];
  f.hive.landingTimers = { set(fn, ms) { armed.push({ fn, ms }); return armed.length; }, clear() {} };
  f.hive.campSuiteJobBoundMs = 60;
  const mk = (b) => ({ gtLane: false, repo: f.repo, target: 'master', branch: b, cardId: 'card-' + b, evidence: { candidate: 'h' } });
  const race = (p) => Promise.race([p.then(() => 'settled'), new Promise((r) => setImmediate(r)).then(() => 'pending')]);
  const first = f.hive.suiteLandingWait('/o/first.json', mk('w/x'));
  assert.equal(armed.length, 1);
  assert.equal(armed[0].ms, 60);
  assert.equal(await race(first), 'pending', 'held until the bound fires');
  armed[0].fn();
  assert.equal(await race(first), 'settled');
  assert.equal(f.kinds('suite-lane-hold-expired').length, 1);
  // A newer wait for another done opens after the expiry; the late settle of the first must not touch it.
  f.hive.campSuiteJobBoundMs = 600000;
  const newer = f.hive.suiteLandingWait('/o/newer.json', mk('w/y'));
  f.hive.settleSuiteLanding('/o/first.json', 'reviewer');
  f.hive.settleSuiteLanding('/o/first.json', 'merged');
  assert.equal(f.hive.suiteLandingWaits.has('/o/newer.json'), true, 'newer wait stays held');
  assert.equal(f.kinds('suite-lane-hold-expired').length, 1, 'no second expiry log');
  assert.equal(f.kinds('suite-lane-review-hold').length, 0, 'no review hold from a late settle');
  assert.equal(f.hive.suiteLandingWaits.has('/o/first.json'), false);
  f.hive.settleSuiteLanding('/o/newer.json', 'merged');
  assert.equal(await race(newer), 'settled');
});

test('saved green route logs its lane hold', async (t) => {
  const f = await savedGreenReplay(t);
  assert.deepEqual(f.kinds('suite-lane-held').map((e) => [e.branch, e.via]), [['w/a', 'saved-green']]);
});

test('saved green infra-unknown releases the suite lane', case2('infra-unknown'));

test('saved green gate-held releases the suite lane', case2('gate-held'));

test('saved green reviewer-routed releases the suite lane', async (t) => {
  const f = await savedGreenReplay(t);
  f.settle('w/a', 'reviewer'); // no batch order is open on this lane
  await until(() => f.started('w/b') === 1);
  assert.equal(f.kinds('suite-lane-review-hold').length, 0);
});

test('reworked head releases the review hold', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.commitOn('w/a', 'rework.txt');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed(), ['w/b:head-not-merged']);
});

test('moved head releases the review hold', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.commitOn('w/a', 'moved.txt');
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
});

test('review hold settles on same card new head', async (t) => {
  const f = await reviewHeld(t);
  f.commitOn('w/a', 'new-head.txt');
  f.queue('w/a'); // not a replay: a fresh done for the same card and branch
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
});

test('review hold logs hold and release', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  const [hold] = f.kinds('suite-lane-review-hold');
  assert.deepEqual([hold.id, hold.branch, hold.head], [cardOf('w/a'), 'w/a', f.tip('w/a')]);
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  const [rel] = f.kinds('suite-lane-review-hold-released');
  assert.equal(rel.id, cardOf('w/a'));
  assert.equal(typeof rel.reason, 'string');
});

test('moved target queues a normal suite job', case3('target-moved', (f) => { f.commitOn('master', 'other.txt'); }));

test('missing candidate queues a normal suite job', case3('candidate-missing', (f) => { f.rewriteHeadRow('w/a', { candidate: 'f'.repeat(40) }); }));

test('changed candidate tree queues a normal suite job', case3('tree-mismatch', (f) => { f.rewriteHeadRow('w/a', { candidate: f.tip('master') }); }));

test('gate-held done keeps its head rows', case4('gate-held', true));

test('review-deferred done keeps its head rows', case4('review-deferred', true));

test('escalated card drops its head rows', case5({ escalation: { reason: 'r', by: 'boss', at: '2026-12-14T00:00:00.000Z', tier: 'top' } }, 'escalated'));

test('review-deferred done on a moved target queues a normal job', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'review-deferred');
  f.commitOn('master', 'moved.txt');
  const before = f.gates.length;
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.r' });
  await until(() => f.gates.length === before + 1);
  assert.deepEqual(f.kinds('suite-green-head-skipped').map((e) => e.reason), ['target-moved']);
});

test('rejected review forgets its queue place', async (t) => {
  const f = floor(t, ['w/a'], { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'reviewer');
  f.sweep();
  assert.ok(f.seq('w/a'), 'kept while in review');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  assert.equal(f.seq('w/a'), undefined);
});

test('infra-unknown retry keeps its queue place', case7('infra-unknown', true));

test('gate-dropped done forgets its queue place', case7('gate-dropped', false));

test('dropped queue state logs its reason', async (t) => {
  const f = await aThenD(t);
  f.merge('w/a');
  const dropped = f.kinds('suite-queue-state-dropped').find((e) => e.branch === 'w/a');
  assert.deepEqual([dropped.card, dropped.reason], [cardOf('w/a'), 'merged']);
});

test('infra-unknown retry drops its queue place on settle', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'infra-unknown');
  f.queue('w/a', { full: f.fulls['w/a'] }); // the same done retries
  assert.deepEqual(f.queuedAt('w/a'), [1, 1]);
  await until(() => f.kinds('suite-started').filter((e) => e.branch === 'w/a').length === 2 || f.kinds('suite-lane-held').length === 1);
  f.settle('w/a', 'declined');
  assert.equal(f.seq('w/a'), undefined);
});

// ---------------------------------------------------------------- gtBatchExpect

test('verdict miss logs head-moved', async (t) => {
  const f = await batchOfThree(t);
  f.commitOn('w/b', 'late.txt');
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed(), ['w/b:head-moved']);
});

test('verdict miss logs head-not-merged', async (t) => {
  const f = await batchOfThree(t);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:head-not-merged']);
});

test('verdict miss logs base-moved', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  f.commitOn('master', 'someone-else.txt');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:base-moved']);
});

test('verdict miss logs tree-mismatch', async (t) => {
  const f = await batchOfThree(t);
  f.hive.gtBatchVerdicts.clear(); // every check passes, but no verdict is cached for the tree
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:tree-mismatch']);
});

test('verdict miss reason order', async (t) => {
  const f = await batchOfThree(t);
  f.commitOn('w/b', 'late.txt'); // head moved
  f.commitOn('master', 'someone-else.txt'); // and the base moved, and w/a is not merged
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:head-moved']);
});

test('camp lane reads only its own expectation', async (t) => {
  const f = await batchOfThree(t);
  f.hive.gtBatchExpect.set(`gt\0${f.repo}\0w/b`, { tip: 'f'.repeat(40), base: 'f'.repeat(40), priorTips: [] });
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed(), [], 'the camp entry matches; the gt entry is not read');
  assert.equal(f.kinds('camp-batch-verdict-used').some((e) => e.branch === 'w/b'), true);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), []);
});

test('restarted Camp logs no verdict miss', async (t) => {
  const f = await batchOfThree(t);
  const g = f.restart();
  assert.equal(g.hive.gtBatchExpect.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
  assert.deepEqual(g.missed(), []);
  assert.equal(g.gates.length, 1, 'a normal suite ran');
});

for (const outcome of ['merged', 'declined', 'failed', 'held-for-boss', 'file-gone']) {
  test(`settled done clears its expectation (${outcome})`, async (t) => {
    const f = await batchOfThree(t);
    f.merge('w/a');
    await until(() => f.results['w/b']);
    assert.ok(f.expect('w/b'));
    if (outcome === 'merged') f.merge('w/b');
    else if (outcome === 'file-gone') { fs.rmSync(f.fulls['w/b']); f.sweep(); } else f.settle('w/b', outcome);
    assert.equal(f.expect('w/b'), undefined);
  });
}

test('gate-held done keeps its expectation', case8('gate-held', true));

test('gate-dropped done clears its expectation', case8('gate-dropped', false));

test('re-queued done uses the newer batch expectation', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.commitOn('master', 'raced-in.txt');
  f.settle('w/b', 'requeued');
  const newer = { tip: f.tip('w/b'), base: f.tip('master'), priorTips: [] };
  f.hive.gtBatchExpect.set(`camp\0${f.repo}\0w/b`, newer); // a newer batch overwrote it
  f.hive.gtBatchVerdicts.clear();
  f.queue('w/b', { full: f.fulls['w/b'] });
  await until(() => f.missed().length === 1);
  assert.deepEqual(f.missed(), ['w/b:tree-mismatch'], 'reason computed against the newer entry, not base-moved');
});

test('closed review clears its expectation', async (t) => {
  const f = await batchOfThree(t, { cards: [{ id: 'rv-b', title: 'review b', status: 'doing', reviewOf: { card: cardOf('w/b') } }] });
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'reviewer');
  f.sweep();
  assert.ok(f.expect('w/b'), 'open review keeps it');
  f.patchCard('rv-b', { status: 'done' });
  f.sweep();
  assert.equal(f.expect('w/b'), undefined);
});
