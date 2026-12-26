'use strict';

// A pre-merge review whose card was sent back, reassigned or closed ends within one route pass and asks nobody for a
// hand merge. From the log of 2026-12-23: a review answered at 02:00:52, its card was sent back at 02:24:07, and the job
// held the WWR lane until its 30 min bound at 02:30:02, then mailed "Hand merge needed" for the sent-back work.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { floor, quiet, commit, ID } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const { until } = require('../test-support/wait.cjs');

const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
const BLOCKING = { ...CLEAN, blocking: [{ id: 'f1', text: 'feature.txt loses the first line' }] };
const SMALL = { lane: 'small' };
const SHORT_BOUND_MS = 50;
const settle = () => new Promise((r) => setImmediate(r));

/** A floor whose review number `at` runs `review`; a small card is reviewed once before the queue and once in the lane. */
async function reviewed(t, at, review) {
  const f = await floor(t, { card: SMALL });
  f.rows = [];
  const append = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (row) => { f.rows.push(row); return append(row); };
  // The lane's review runs for real instead of reusing the one from before the queue.
  f.hive.mergeReviewedAt = () => false;
  f.reviews = 0;
  f.hive.setMergeReviewer({ reviewBranch: async () => (++f.reviews === at ? review(f) : CLEAN) });
  f.laneEnd = () => f.rows.find((r) => r.kind === 'suite-finished' && r.job === 'merge-review');
  f.queueEnd = () => f.rows.find((r) => r.kind === 'queue-review-finished');
  f.sendCardBack = () => f.hive.applyRework('god-1', f.hive.normalize({ to: 'w1', act: 'request', subject: 'Rework ' + ID, body: 'guard the empty file', rework: ID, escalate: false }, 'god-1'));
  f.reach = async (cond) => { f.done(); await until(() => { f.hive.routeOnce(); return cond(); }); };
  return f;
}

/** The floor with review number `at` left unanswered until the test lets it. */
async function hung(t, at) {
  let answer;
  const held = new Promise((r) => { answer = () => r(CLEAN); });
  t.after(() => answer());
  const f = await reviewed(t, at, () => held);
  f.answer = answer;
  await f.reach(() => f.reviews === at);
  return f;
}

function assertNobodyAsked(f) {
  assert.deepEqual(f.rows.filter((r) => r.kind === 'auto-merge-held'), []);
  assert.deepEqual(f.bossMail().filter((m) => /hand merge|not merged/i.test(m.subject + ' ' + m.body)).map((m) => m.subject), []);
}

const MOVES = {
  'sent-back': (f) => assert.equal(f.sendCardBack().ok, true),
  reassigned: async (f) => {
    await f.hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: f.home });
    assert.equal(f.hive.patchTask(ID, { assignee: 'w2' }), true);
  },
  closed: (f) => assert.equal(f.hive.patchTask(ID, { status: 'done' }), true),
};

for (const [reason, move] of Object.entries(MOVES)) {
  test(`a card ${reason} during its review in the lane ends the job in one route pass and frees the lane`, async (t) => {
    const f = await hung(t, 2);
    assert.equal(f.laneEnd(), undefined, 'the review holds the lane');
    await move(f);
    f.hive.routeOnce();
    await settle();
    const end = f.laneEnd();
    assert.equal(end?.outcome, 'abandoned');
    assert.equal(end.reason, reason);
    await Promise.all([...f.hive.suiteLaneLanding.values()]);
    assertNobodyAsked(f);
    f.answer();
    await quiet(f);
    assert.equal(f.tip(), f.base, 'the late answer merges nothing');
    assertNobodyAsked(f);
  });
}

test('a send-back while the review before the queue runs ends it, and the done is refused, not handed to the Boss', async (t) => {
  const f = await hung(t, 1);
  assert.equal(f.sendCardBack().ok, true);
  f.hive.routeOnce();
  await settle();
  assert.equal(f.queueEnd()?.outcome, 'abandoned');
  assert.equal(f.queueEnd().reason, 'sent-back');
  await quiet(f);
  const outbox = path.join(f.home, 'hive', 'agents', 'w1', 'outbox');
  await f.settled(() => fs.readdirSync(outbox).every((x) => !x.endsWith('.json')));
  assert.deepEqual(f.bossMail().filter((m) => m.act === 'done'), []);
  assert.deepEqual(f.rows.filter((r) => r.kind === 'suite-queued'), []);
  assertNobodyAsked(f);
});

for (const reason of ['reassigned', 'closed']) {
  test(`a card ${reason} while the review before the queue runs ends it and queues nothing`, async (t) => {
    const f = await hung(t, 1);
    await MOVES[reason](f);
    f.hive.routeOnce();
    await settle();
    assert.equal(f.queueEnd()?.outcome, 'abandoned');
    assert.equal(f.queueEnd().reason, reason);
    f.answer();
    await quiet(f);
    assert.equal(f.tip(), f.base, 'the late answer merges nothing');
    assert.deepEqual(f.rows.filter((r) => r.kind === 'suite-queued'), []);
    assertNobodyAsked(f);
  });
}

/** The lane's review never answers and its bound passes; no route pass gets to look at the card first. */
const timesOut = (before) => (f) => {
  f.hive.campSuiteJobBoundMs = SHORT_BOUND_MS;
  f.hive.sweepSuiteQueueState = () => {};
  before(f);
  return new Promise(() => {});
};

test('a review that times out on a head already sent back asks nobody for a hand merge', async (t) => {
  const f = await reviewed(t, 2, timesOut((x) => assert.equal(x.sendCardBack().ok, true)));
  await f.reach(() => !!f.laneEnd());
  assert.equal(f.laneEnd().outcome, 'abandoned');
  assert.equal(f.laneEnd().reason, 'sent-back');
  assertNobodyAsked(f);
});

test('a review that times out on a live card still goes to the Boss', async (t) => {
  const f = await reviewed(t, 2, timesOut(() => {}));
  await f.reach(() => !!f.laneEnd());
  assert.equal(f.laneEnd().outcome, 'timeout');
  assert.equal(f.rows.filter((r) => r.kind === 'auto-merge-held').length, 1);
});

/** The lane's review answers clean on a target that moved, so the job rebases the branch and its second gate run hangs. */
async function hungGate(t, onPrepare = () => {}) {
  let release;
  const held = new Promise((r) => { release = r; });
  t.after(() => release({ ok: false, reason: 'released by the test' }));
  let gated = false;
  const f = await reviewed(t, 2, (x) => {
    x.reviewedHead = x.head();
    const prepare = x.hive.prepareSuiteOffMain.bind(x.hive);
    x.hive.prepareSuiteOffMain = (...args) => { onPrepare(x); return prepare(...args); };
    x.hive.withBatchGateRun = () => { gated = true; return held; };
    commit(x.repo, 'other.txt', 'someone else landed\n');
    return CLEAN;
  });
  await f.reach(() => gated);
  assert.notEqual(f.head(), f.reviewedHead, 'the job rebased the worker branch');
  return f;
}

async function assertEndsInOnePass(f) {
  f.hive.routeOnce();
  await settle();
  assert.equal(f.laneEnd()?.outcome, 'abandoned');
  assert.equal(f.laneEnd().reason, 'sent-back');
  await Promise.all([...f.hive.suiteLaneLanding.values()]);
  assertNobodyAsked(f);
}

test('a send-back during the second gate run, after the job rebased the branch, ends the job', async (t) => {
  const f = await hungGate(t);
  assert.equal(f.sendCardBack().ok, true);
  assert.equal(f.card().sentBackHead.head, f.head(), 'the send-back names the rebased tip');
  await assertEndsInOnePass(f);
});

test('a send-back of the old tip that lands as the job rebases the branch ends the job', async (t) => {
  let sweep;
  const f = await hungGate(t, (x) => {
    // No pass looks at the card until the branch has moved.
    sweep = x.hive.sweepSuiteQueueState;
    x.hive.sweepSuiteQueueState = () => {};
    assert.equal(x.sendCardBack().ok, true);
  });
  assert.equal(f.card().sentBackHead.head, f.reviewedHead);
  f.hive.sweepSuiteQueueState = sweep;
  await assertEndsInOnePass(f);
});

test('blocking findings go back at once when the target moved: no second gate runs first', async (t) => {
  const gates = [];
  const f = await reviewed(t, 2, (x) => {
    const prepare = x.hive.prepareSuiteOffMain.bind(x.hive);
    x.hive.prepareSuiteOffMain = (plan, ...rest) => { gates.push(plan.branch); return prepare(plan, ...rest); };
    commit(x.repo, 'other.txt', 'someone else landed\n');
    return BLOCKING;
  });
  await f.reach(() => !!f.laneEnd());
  assert.ok(f.card().sentBackHead, 'the findings went back to the worker');
  assert.deepEqual(gates, []);
  assert.equal(f.reviews, 2, 'the same commits are not reviewed again');
});
