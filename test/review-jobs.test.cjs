'use strict';

// One pre-merge review job on its own: what ends it, what does not, and which gate run it takes with it.
// The whole path is in review-ends-on-send-back.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { startReviewJob, sweepReviewJobs, reviewWait } = loadTs('src/main/reviewJobs.ts');
const { settleHandoff } = loadTs('src/shared/settleHandoff.ts');

const HEAD = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);

/** One job on a hive that is only a card, a log and the lane runs. */
function unit(t, extra = {}) {
  const u = { card: { id: 'c', status: 'todo', assignee: 'w1' }, gitReads: 0 };
  u.hive = {
    readLedger: () => u.ledger === null ? null : [u.card],
    cardRecord: () => u.card,
    headAtOrBefore: () => { u.gitReads++; return false; },
    appendLog() {},
    suiteLaneRuns: new Set(),
  };
  u.stop = { value: false };
  u.job = startReviewJob(u.hive, { sender: 'w1', repo: '/r', head: HEAD, cardId: 'c', stop: u.stop, ...extra });
  let release;
  u.step = reviewWait(u.stop, new Promise((r) => { release = r; }));
  t.after(() => release());
  u.release = release;
  u.sendBack = (head) => { u.card = { ...u.card, sendBacks: 1, sentBackHead: { head, at: '2026-12-23T08:24:07.000Z', by: 'god' } }; };
  return u;
}

test('ending a job aborts the gate its run started, and only that one', async (t) => {
  const u = unit(t);
  const run = (candidate) => { const r = { repo: '/r', candidate, abort: new AbortController() }; u.hive.suiteLaneRuns.add(r); return r; };
  const own = run('own');
  const other = run('other');
  u.stop.gate = { repo: '/r', candidate: 'own' };
  u.sendBack(HEAD);
  sweepReviewJobs(u.hive);
  await u.job.ended;
  assert.equal(u.stop.value, true, 'the run is told to stop');
  assert.equal(own.abort.signal.aborted, true);
  assert.equal(other.abort.signal.aborted, false);
});

test('a job whose run is moving the card itself is not ended', async (t) => {
  const u = unit(t);
  u.release();
  await u.step;
  u.sendBack(HEAD);
  sweepReviewJobs(u.hive);
  assert.equal(u.job.reason, undefined);
});

test('a job the Boss close lands is not ended by the close', (t) => {
  const u = unit(t, { closeRequested: () => true });
  u.card = { ...u.card, status: 'done' };
  sweepReviewJobs(u.hive);
  assert.equal(u.job.reason, undefined);
});

test('a send-back of an older head leaves the job alone and is judged once, not every pass', (t) => {
  const u = unit(t);
  u.sendBack(OLDER);
  for (let i = 0; i < 3; i++) sweepReviewJobs(u.hive);
  assert.equal(u.job.reason, undefined);
  assert.equal(u.gitReads, 1);
});

test('a pool card whose new assignee is released in the same write ends the job; its own hand-off does not', (t) => {
  const u = unit(t);
  const write = (patch) => { u.card = settleHandoff(u.card, { ...u.card, ...patch }, '2026-12-23T08:24:07.000Z').card; };
  write({ project: 'PokeCamp', kind: 'code', steps: [{ title: 'work', kind: 'code' }], review: { head: HEAD } });
  assert.equal(u.card.assignee, '', 'the hand-off released the sender');
  sweepReviewJobs(u.hive);
  assert.equal(u.job.reason, undefined);
  write({ assignee: 'w2' });
  assert.equal(u.card.assignee, '', 'the new assignee was released too');
  sweepReviewJobs(u.hive);
  assert.equal(u.job.reason, 'reassigned');
});

test('an owner cleared by the hand-off, or a ledger that does not read, ends nothing', (t) => {
  const u = unit(t);
  u.card = { ...u.card, assignee: undefined };
  sweepReviewJobs(u.hive);
  assert.equal(u.job.reason, undefined);
  u.ledger = null;
  sweepReviewJobs(u.hive);
  assert.equal(u.job.reason, undefined);
});
