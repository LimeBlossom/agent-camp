'use strict';

// Part 2 of the 1485 size-skip routing tests (split to stay under the 120s file cap); the contract and seams are in test-support/size-skip-routing-1485-fixture.cjs.

const test = require('node:test');
const { assert, fs, os, path, spawnSync, HiveManager, owedFindings, TARGET, BRANCH, ID, REVIEWER, TOKENS, CLEAN, GREEN, sleep, git, BASE_TEXT, CARD, DONE_BODY, CHANGES, changeOf, floor, notSkippedLogAt, rmTree, loadTs } = require('../test-support/size-skip-routing-1485-fixture.cjs');

// ---- revalidate at apply ----

test('a done whose branch head moves between measure and apply, after a skip at an older head, opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(2);
  let moved = null;
  f.state.afterMeasure = (id, head) => { if (head === b && !moved) moved = f.work(1); };
  f.done();
  await f.waitFor(() => !!moved && f.skipped() === undefined, 'the apply after the head moved');
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b) && notSkippedLogAt(f, moved));
  assert.equal(f.skipped(), undefined);
});

test('a done whose card is escalated between measure and apply, after a skip at an older head, opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(2);
  let hit = false;
  f.state.afterMeasure = (id, head) => { if (head === b && !hit) { hit = true; f.patch(changeOf(f, 'escalation')); } };
  f.done();
  await f.waitFor(() => hit && f.skipped() === undefined, 'the apply after the escalation');
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.skipped(), undefined);
});

test('a done whose card is closed between measure and apply, after a skip at an older head, logs no review-skipped-small and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(2);
  let hit = false;
  f.state.afterMeasure = (id, head) => { if (head === b && !hit) { hit = true; f.patch({ status: 'done', result: 'closed by the Boss' }); } };
  f.done();
  await f.waitFor(() => hit && f.skipped() === undefined, 'the apply after the close');
  await f.settle();
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.skipped(), undefined);
});

test('after a 5-line skip at head A, a done at head B whose card is reassigned between measure and apply logs no review-skipped-small, opens a review card and skippedDoneOf(card) is undefined, and head A landing later opens a review card', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const b = f.work(2);
  let hit = false;
  f.state.afterMeasure = (id, head) => { if (head === b && !hit) { hit = true; f.patch({ assignee: 'w2' }); } };
  f.done();
  await f.waitFor(() => hit && f.skipped() === undefined, 'the apply after the reassignment');
  assert.ok(notSkippedLogAt(f, b));
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card after head A landed');
  assert.notEqual(f.card().status, 'done', 'head A landing does not close the card');
  assert.equal(f.skipped(), undefined);
});

// ---- repeat dones, restarts, new heads ----

test('a second done at the same head runs the git reads again and opens no review card', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads, 'the second measure');
  f.state.release();
  await f.waitFor(() => f.landed(a) && f.card().status === 'done', 'the merge and close');
  assert.equal(f.reviewCards().length, 0);
  assert.ok(f.skipLogs().length >= 2, 'each skipped done logs its own skip');
});

test('a second done at the same head after escalation, send-back, owed findings, review.by, Lime approval or net higher opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  for (const name of ['escalation', 'send-back', 'owed findings', 'review.by', 'Lime approval', 'net higher']) {
    const f = await floor(t);
    await f.skipAt();
    const reads = f.diffReads();
    f.patch(changeOf(f, name));
    f.done();
    await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, name + ': the refused repeat measure');
    f.state.release();
    await f.waitFor(() => !!f.openReview(), name + ': the review card');
    assert.equal(f.skipped(), undefined, name);
  }
});

test('a done after restart runs the git reads again and a 31-line head opens a review card', async (t) => {
  const f = await floor(t);
  await f.restart();
  f.state.reads.length = 0;
  f.work(31);
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(f.diffReads() > 0, 'the restarted Hive measured the diff');
  assert.equal(f.skipLogs().length, 0);
});

test('a done at a new 31-line head after a skipped 5-line head opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  await f.skipAt();
  const b = f.work(31);
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, 'the measure at the new head');
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
});

async function staleSkipThenLand(t) {
  const f = await floor(t);
  const a = await f.skipAt();
  const reads = f.diffReads();
  f.work(31);
  f.done();
  await f.waitFor(() => f.diffReads() > reads && f.skipped() === undefined, 'the refused measure at head B');
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card after head A landed');
  assert.notEqual(f.card().status, 'done', 'closeAfterMerge did not close the card');
}

test('skip a 5-line done at head A, send a refused 31-line done at head B, then closeAfterMerge does not close the card and a review card is open', staleSkipThenLand);

test('a skip at head A, then a refused 31-line done at head B, then head A landing leaves closeAfterMerge opening a review card, not closing', staleSkipThenLand);

test('a merge tail at head B after a skip at head A treats the done as not skipped and opens a review card', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  const b = f.work(31);
  // A missed delete: the head-A entry is back after the head-B measure, so only the head pin protects the tail.
  f.state.afterMeasure = (id, head) => { if (head === b) f.hive.skippedDones.set(ID, { head: a, by: 'w1' }); };
  f.done();
  f.state.release();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.ok(notSkippedLogAt(f, b));
  assert.equal(f.revokes().filter((r) => r.head === b).length, 0, 'the tail did not treat head B as skipped');
});
