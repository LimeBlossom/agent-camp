'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { hasWorkInFlight, mergeOnlyHolds, mergeOnlyHoldsWake, mergeOnlyLines, MergeOnlySkipLog } = loadTs('src/shared/mergeOnly.ts');
const { planPoolClaim, diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-15T12:00:00Z';
const card = (id, extra = {}) => ({ id, status: 'todo', assignment: 'pool', project: 'P', kind: 'code', priority: 'medium', createdAt: NOW, dependsOn: [], ...extra });
const worker = { id: 'w1', dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['P'] };

test('a bare todo card is fresh; any branch, review or send-back marks work in flight', () => {
  assert.equal(hasWorkInFlight(card('a')), false);
  for (const extra of [
    { branch: 'wt/a' }, { resolvedBranch: 'r/a' }, { sendBacks: 1 }, { reviewSendBacks: 2 }, { sentBackHead: { head: 'h' } },
    { queueDecline: { branch: 'b' } }, { suiteDecline: {} }, { testsReady: {} }, { reviewPassed: {} }, { reviewOf: { card: 'x' } },
    { review: { round: 1 } }, { reviewHistory: [{ round: 1 }] }, { stepsDone: [{ step: 0 }] }, { heldAnswer: {} }, { claimId: 'c' },
    { preferredAssignee: 'w1', preferredUntil: NOW }, { handedOff: {} }
  ]) assert.equal(hasWorkInFlight(card('a', extra)), true, JSON.stringify(extra));
  assert.equal(hasWorkInFlight(card('a', { status: 'doing' })), true);
  assert.equal(hasWorkInFlight(card('a', { sendBacks: 0, branch: '' })), false);
});

test('holds only when on, and a preferred assignee with no reservation does not count as work', () => {
  assert.equal(mergeOnlyHolds(false, card('a')), false);
  assert.equal(mergeOnlyHolds(true, card('a')), true);
  assert.equal(mergeOnlyHolds(true, card('a', { preferredAssignee: 'w1' })), true);
  assert.equal(mergeOnlyHolds(true, card('a', { branch: 'b' })), false);
});

test('a dormant worker is not woken for fresh cards only; mail or a live session or any rework card wakes it', () => {
  const fresh = [card('a'), card('b')];
  assert.equal(mergeOnlyHoldsWake(true, { live: false, hasMail: false, cards: fresh }), true);
  assert.equal(mergeOnlyHoldsWake(false, { live: false, hasMail: false, cards: fresh }), false);
  assert.equal(mergeOnlyHoldsWake(true, { live: true, hasMail: false, cards: fresh }), false);
  assert.equal(mergeOnlyHoldsWake(true, { live: false, hasMail: true, cards: fresh }), false);
  assert.equal(mergeOnlyHoldsWake(true, { live: false, hasMail: false, cards: [...fresh, card('c', { sendBacks: 1 })] }), false);
  assert.equal(mergeOnlyHoldsWake(true, { live: false, hasMail: false, cards: [] }), false);
});

test('the pool skips fresh cards while merge-only is on and still claims a send-back', () => {
  const skipped = [];
  const state = { workers: [worker], mergeOnly: true, onMergeOnlySkip: (id) => skipped.push(id) };
  assert.equal(planPoolClaim([card('fresh')], state), null);
  assert.deepEqual(skipped, ['fresh']);
  const plan = planPoolClaim([card('fresh'), card('rework', { sendBacks: 1, createdAt: '2026-12-16T00:00:00Z' })], state);
  assert.equal(plan.cardId, 'rework');
  assert.equal(planPoolClaim([card('fresh')], { workers: [worker] }).cardId, 'fresh');
});

test('the pool diagnosis does not count held cards as a stalled queue', () => {
  const held = diagnosePoolNoProposal([card('fresh')], { workers: [worker], mergeOnly: true });
  assert.equal(held.todoCount, 0);
  assert.equal(diagnosePoolNoProposal([card('fresh')], { workers: [worker] }).todoCount, 1);
});

test('the skip log writes once per interval and then carries every card skipped since', () => {
  const log = new MergeOnlySkipLog(1000);
  assert.deepEqual(log.note('a', 0), ['a']);
  assert.equal(log.note('a', 10), null);
  assert.equal(log.note('b', 500), null);
  assert.deepEqual(log.note('a', 1000), ['a', 'b']);
  assert.equal(log.note('a', 1001), null);
});

test('the Boss floor line appears only while on', () => {
  assert.deepEqual(mergeOnlyLines(false), []);
  assert.equal(mergeOnlyLines(true).length, 1);
  assert.match(mergeOnlyLines(true)[0], /^MERGE-ONLY: new dispatch is paused/);
});
