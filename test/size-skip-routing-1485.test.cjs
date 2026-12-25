'use strict';

// Part 1 of the 1485 size-skip routing tests (split to stay under the 120s file cap); the contract and seams are in test-support/size-skip-routing-1485-fixture.cjs.

const test = require('node:test');
const { assert, fs, os, path, spawnSync, HiveManager, owedFindings, TARGET, BRANCH, ID, REVIEWER, TOKENS, CLEAN, GREEN, sleep, git, BASE_TEXT, CARD, DONE_BODY, CHANGES, changeOf, floor, notSkippedLogAt, rmTree, loadTs } = require('../test-support/size-skip-routing-1485-fixture.cjs');

// ---- the skip ----

test('a 5-line done opens no review card and logs review-skipped-small {lines:5, files:1}', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head) && f.card().status === 'done', 'the merge and close');
  assert.equal(f.reviewCards().length, 0);
  const rows = f.skipLogs();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].head, head);
  assert.equal(rows[0].lines, 5);
  assert.equal(rows[0].files, 1);
});

test('a skipped 5-line done merges and closes from paperwork with no review card and skippedDoneOf(card) is undefined after close', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head) && f.card().status === 'done', 'the merge and close');
  assert.match(String(f.card().result), /Closed by the harness/);
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.skipped(), undefined);
});

test('a 31-line done opens a review card', async (t) => {
  const f = await floor(t);
  f.work(31);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);
});

// ---- refused measures ----

test('a done whose diff read fails after a skip at an older head opens a review card and skippedDoneOf(card) is undefined; a done whose merge-base read fails opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const b = f.work(2);
  f.state.failRead = 'diff';
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, 'the failed measure at ' + b.slice(0, 7));
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.skipped(), undefined);
  assert.notEqual(a, b);

  const g = await floor(t);
  g.state.failRead = 'merge-base';
  g.work(5);
  g.done();
  await g.waitFor(() => !!g.openReview(), 'the review card after a failed merge-base');
  assert.equal(g.skipLogs().length, 0);
  assert.equal(g.skipped(), undefined);
});

test('an escalated 5-line done opens a review card', async (t) => {
  const f = await floor(t, { card: changeOf(null, 'escalation') });
  f.work(5);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);
});

async function refusedByCard(t, name) {
  const f = await floor(t);
  f.patch(changeOf(f, name));
  f.work(5);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);
}

test('a 5-line done on a card with sentBackHead opens a review card', (t) => refusedByCard(t, 'send-back'));
test('a 5-line done on a card with owed findings opens a review card', (t) => refusedByCard(t, 'owed findings'));
test('a 5-line done on a card with review.by opens a review card', (t) => refusedByCard(t, 'review.by'));
test('a 5-line done on a card needing Lime approval opens a review card', (t) => refusedByCard(t, 'Lime approval'));
test('a 5-line done on a card with netHigherHeld opens a review card', (t) => refusedByCard(t, 'net higher'));

// ---- a card whose branch is only in resolvedBranch (627) ----

test('a small done that names the recorded branch skips the review', async (t) => {
  const f = await floor(t, { noBranch: true, card: { resolvedBranch: BRANCH } });
  const head = f.work(5);
  f.done(DONE_BODY);
  await f.waitFor(() => f.reviewCards().length || (f.landed(head) && f.card().status === 'done'), 'the merge and close, or a review');
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.skipLogs().length, 1);
  assert.equal(f.skipLogs()[0].head, head);
});

test('a small done on the sender\'s own recorded branch skips the review without naming it', async (t) => {
  const own = 'w1/' + ID;
  const f = await floor(t, { noBranch: true, card: { resolvedBranch: own } });
  git('-C', f.wt, 'checkout', '-qb', own);
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.reviewCards().length || (f.landed(head) && f.card().status === 'done'), 'the merge and close, or a review');
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.skipLogs().length, 1);
  assert.equal(f.skipLogs()[0].head, head);
});

test('a small done that names nothing opens a review when only an earlier done recorded the branch', async (t) => {
  const f = await floor(t, { noBranch: true, card: { resolvedBranch: BRANCH } });
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.openReview() || f.landed(head), 'the review card');
  assert.ok(f.openReview());
  assert.equal(f.landed(head), false);
  assert.equal(f.skipLogs().length, 0);
});
