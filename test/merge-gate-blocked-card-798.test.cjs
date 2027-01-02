'use strict';

// Card 798: a card held for the Boss is never auto-landed, and the harness close of a replayed review done
// refuses (without landing) a held card or one with merge-review verdicts owed, like a Boss close.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { cancelMergeForSendBack, closeReplayedReviewDone } = loadTs('src/main/hiveReview.ts');

const passed = { repo: '/r', branch: 'w/c', head: 'abc12345', target: 'lime/local' };

function fake(card) {
  const logs = [];
  let landed = 0;
  let patched = 0;
  const self = {
    ledgerBatch: undefined,
    readLedger: () => [card],
    cardRecord: () => card,
    appendLog: (e) => logs.push(e),
    reviewFindingIdsOf: (c) => (c.mergeReview?.findings ?? []).map((f) => f.id),
    registry: () => ({ agents: {} }),
    landPush: () => { landed++; return { state: 'pushed' }; },
    patchTask: () => { patched++; return true; },
    flushDeferredAsks: () => {},
  };
  return { self, logs, count: () => ({ landed, patched }) };
}

test('a bossTriage card cancels the auto-merge land; a Boss close still merges', () => {
  const card = { id: 'c1', status: 'doing', bossTriage: { at: 'x', reason: 'held after 2 send-backs' } };
  const f = fake(card);
  assert.equal(cancelMergeForSendBack.call(f.self, { branch: 'w/c', cardId: 'c1' }, 'abc12345', false), true);
  assert.equal(f.logs[0].kind, 'auto-merge-cancelled-boss-triage');
  assert.equal(cancelMergeForSendBack.call(f.self, { branch: 'w/c', cardId: 'c1' }, 'abc12345', true), false);
});

test('other boss holds (no base) do not cancel a fresh accept', () => {
  const f = fake({ id: 'c5', status: 'doing', bossTriage: { at: 'x', reason: 'project has no base' } });
  assert.equal(cancelMergeForSendBack.call(f.self, { branch: 'w/c', cardId: 'c5' }, 'abc12345', false), false);
});

test('a card with no hold is not cancelled', () => {
  const f = fake({ id: 'c2', status: 'doing' });
  assert.equal(cancelMergeForSendBack.call(f.self, { branch: 'w/c', cardId: 'c2' }, 'abc12345', false), false);
});

test('harness close refuses a held card without landing or closing', () => {
  const card = { id: 'c3', status: 'doing', reviewPassed: passed, bossTriage: { at: 'x', reason: 'held after 2 send-backs' } };
  const f = fake(card);
  assert.equal(closeReplayedReviewDone.call(f.self, 'c3', 'abc12345', 'lime/local'), 'refused');
  assert.deepEqual(f.count(), { landed: 0, patched: 0 });
  assert.equal(f.logs[0].kind, 'review-held-done-close-refused');
});

test('harness close refuses with merge-review verdicts owed, without landing', () => {
  const card = { id: 'c4', status: 'doing', reviewPassed: passed, mergeReview: { findings: [{ id: 'abc#1', text: 'a.ts:1 bad' }] } };
  const f = fake(card);
  assert.equal(closeReplayedReviewDone.call(f.self, 'c4', 'abc12345', 'lime/local'), 'refused');
  assert.deepEqual(f.count(), { landed: 0, patched: 0 });
  assert.match(f.logs[0].reason, /verdict|finding/i);
});
