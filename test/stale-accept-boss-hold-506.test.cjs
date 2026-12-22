'use strict';

// Card 506: a stale reviewer accept must not let auto-merge land a card held for the Boss or reworked by the Boss.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { reviewerPassedAtTip, cancelMergeForSendBack } = loadTs('src/main/hiveReview.ts');
const { sendBackCapHold } = loadTs('src/main/hiveRework.ts');
const { markCardMerged } = loadTs('src/main/hiveAutoMerge.ts');

const passed = { repo: '/r', branch: 'w/c', head: 'abc12345', target: 'lime/local' };

function fake(card, extra = {}) {
  const logs = [];
  const patches = [];
  const self = {
    reviewLedger: () => [card],
    readLedger: () => [card],
    cardRecord: () => card,
    appendLog: (e) => logs.push(e),
    patchTask: (id, p) => { patches.push(p); return true; },
    ffRepoDeps: () => { throw new Error('the tip check must not be reached'); },
    openReviewCardsOf: () => extra.open ?? [],
    headAtOrBefore: (_w, h, s) => h === s || extra.ancestors?.[h] === s,
    ...extra.self,
  };
  return { self, logs, patches };
}

test('held card + stale accept: no accept is read', () => {
  const f = fake({ id: 'c1', reviewPassed: passed, bossTriage: { at: 'x', reason: 'held after 3 send-backs: x' } });
  assert.equal(reviewerPassedAtTip.call(f.self, 'c1'), false);
});

test('a Boss rework of the accepted head leaves no accept', () => {
  const f = fake({ id: 'c2', reviewPassed: passed, sentBackHead: { head: 'abc12345', at: 't', by: 'boss' } });
  assert.equal(reviewerPassedAtTip.call(f.self, 'c2'), false);
});

test('a rebased merge head is covered by the send-back of the tip it came from', () => {
  const card = { id: 'c3', sentBackHead: { head: 'tip00001', at: 't', by: 'boss' }, testsReady: { worktree: '/w' } };
  const f = fake(card);
  assert.equal(cancelMergeForSendBack.call(f.self, { branch: 'w/c', cardId: 'c3' }, 'rebased1', false), false);
  assert.equal(cancelMergeForSendBack.call(f.self, { branch: 'w/c', cardId: 'c3' }, 'rebased1', false, 'tip00001'), true);
  assert.equal(cancelMergeForSendBack.call(f.self, { branch: 'w/c', cardId: 'c3' }, 'rebased1', true, 'tip00001'), false);
});

test('the send-back cap hold drops the accept', () => {
  const card = { id: 'c4', sendBacks: 3, reviewPassed: passed };
  const f = fake(card, { self: { isBossActor: () => false, bossException: () => {}, appendLog: () => {} } });
  const out = sendBackCapHold.call(f.self, 'harness', { subject: 's', body: 'b' }, card, { sendBacks: 4 });
  assert.equal(out.ok, false);
  assert.ok('reviewPassed' in f.patches[0] && f.patches[0].reviewPassed === undefined);
  assert.ok(f.patches[0].bossTriage);
});

test('a held-after-send-backs note never turns into "merged"', () => {
  const note = 'held for a Boss hand merge (held after 2 send-backs: x sent it back again)';
  const card = { id: 'c5', status: 'todo', notes: [note] };
  const f = fake(card, { self: { tasks: () => ({ tasks: [card] }), clearSuiteRuns: () => {}, replayConcluded: () => {} } });
  markCardMerged.call(f.self, 'c5', 'abcdef1234', 'lime/local');
  assert.equal(f.patches.length, 0);
});

test('a non-cap hold does not void a fresh accept', () => {
  const f = fake({ id: 'c6', reviewPassed: passed, bossTriage: { at: 'x', reason: 'no base branch' } }, { self: { ffRepoDeps: () => ({}) } });
  assert.notEqual(f.self.ffRepoDeps, undefined);
  assert.doesNotThrow(() => reviewerPassedAtTip.call(f.self, 'c6'));
});

test('a sent-back full sha voids an abbreviated accept; a rebased accept is covered', () => {
  const a = fake({ id: 'c7', reviewPassed: passed, sentBackHead: { head: 'abc12345ffff', at: 't', by: 'boss' } });
  assert.equal(reviewerPassedAtTip.call(a.self, 'c7'), false);
  const b = fake({ id: 'c8', reviewPassed: passed, testsReady: { worktree: '/w' }, sentBackHead: { head: 'zzz', at: 't', by: 'boss' } }, { ancestors: { abc12345: 'zzz' } });
  assert.equal(reviewerPassedAtTip.call(b.self, 'c8'), false);
});

test('an open review round leaves no accept', () => {
  const f = fake({ id: 'c9', reviewPassed: passed }, { open: [{ id: 'rv' }] });
  assert.equal(reviewerPassedAtTip.call(f.self, 'c9'), false);
});
