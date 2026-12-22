'use strict';

// Boss split (2026-12-15): every Boss-bound mail is put in the Decider (Pikachu) or Dispatcher (Pichu) lane in code.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { classifyBossMail, bossLaneTarget, shouldCompactAfterDecision, BOSS_MAIL_KIND_LANE, isBossMailKind, PICHU_ID, PIKACHU_COMPACT_FLOOR_TOKENS } = loadTs('src/shared/bossLane.ts');

const camp = (subject, extra = {}) => ({ from: 'harness', subject, act: 'inform', requires_reply: false, needs_human: false, ...extra });

test('decision mail goes to the decider', () => {
  for (const s of [
    'HUMAN ANSWER on task "ASK ME: pick a Gust look"',
    '4500-12: held after 3 send-backs, decide what happens',
    '4500-12: blocking merge review finding(s); send-back',
    'AUTO-MERGE REFUSED bulbasaur/4500-12 for 3',
    'AUTO-MERGE HELD bulbasaur/4500-12 for 3',
    'Merge ask held: 4500-12',
    '4500-12: the reviewer needs your decision',
    "4500-12: reviewer accepted, the card needs Lime's approval"
  ]) assert.equal(classifyBossMail(camp(s)), 'decider', s);
  assert.equal(classifyBossMail({ from: 'human', subject: 'anything', act: 'inform' }), 'decider');
  assert.equal(classifyBossMail(camp('x', { needs_human: true })), 'decider');
  assert.equal(classifyBossMail(camp('a card idea', { act: 'propose' })), 'decider');
});

test('routine Camp mail goes to the dispatcher, and unknown mail too', () => {
  for (const s of [
    'Hourly ops standup',
    'Tepig answered its nudge with no work: its cards wait on something',
    "bulbasaur-muek's done was dropped (review-accepted-1)",
    'No model progress: Tepig',
    'Net: higher token verdict holds 4500-12',
    'Tepig cannot start card 4500-12',
    '4500-12: merge review unavailable; held, not failed',
    'Pool stalled: 3 idle workers, no card they can claim',
    'Tepig is stuck',
    'Something nobody has seen before'
  ]) assert.equal(classifyBossMail(camp(s)), 'dispatcher', s);
});

test('a kind named at the send site fixes the lane over the subject', () => {
  assert.equal(classifyBossMail(camp('HUMAN ANSWER lookalike', { bossKind: 'standup' })), 'dispatcher');
  assert.equal(classifyBossMail(camp('plain words', { bossKind: 'friction-digest' })), 'decider');
  for (const [kind, lane] of Object.entries(BOSS_MAIL_KIND_LANE)) assert.equal(classifyBossMail(camp('x', { bossKind: kind })), lane, kind);
  assert.equal(isBossMailKind('standup'), true);
  assert.equal(isBossMailKind('toString'), false);
  assert.equal(isBossMailKind('nope'), false);
});

test('worker mail: a question, a request or a done is a decision, a plain inform is not', () => {
  const w = (act, requires_reply = false) => ({ from: 'tepig-x', subject: 'hi', act, requires_reply, fromAgent: true });
  assert.equal(classifyBossMail(w('request', true)), 'decider');
  assert.equal(classifyBossMail(w('query', true)), 'decider');
  assert.equal(classifyBossMail(w('done')), 'decider');
  assert.equal(classifyBossMail({ ...w('done'), handedOff: true }), 'handled');
  assert.equal(classifyBossMail({ ...w('request'), handedOff: true }), 'decider');
  assert.equal(classifyBossMail(w('inform', true)), 'decider');
  assert.equal(classifyBossMail(w('inform')), 'dispatcher');
});

test('mail from Pichu is always an escalation to the decider', () => {
  assert.equal(classifyBossMail({ from: PICHU_ID, subject: 'Hourly ops standup', act: 'inform', bossKind: 'standup' }), 'decider');
});

test('bossLaneTarget falls back to Pikachu when no Pichu is on the roster', () => {
  assert.equal(bossLaneTarget('dispatcher', 'god', 'pichu'), 'pichu');
  assert.equal(bossLaneTarget('dispatcher', 'god', null), 'god');
  assert.equal(bossLaneTarget('decider', 'god', 'pichu'), 'god');
});

test('Pikachu compacts after a decision only with an empty inbox and a context above the floor', () => {
  const base = { decisionsSinceCompact: 1, inboxPending: 0, contextTokens: PIKACHU_COMPACT_FLOOR_TOKENS, canCompact: true };
  assert.equal(shouldCompactAfterDecision(base), true);
  assert.equal(shouldCompactAfterDecision({ ...base, decisionsSinceCompact: 0 }), false);
  assert.equal(shouldCompactAfterDecision({ ...base, inboxPending: 1 }), false);
  assert.equal(shouldCompactAfterDecision({ ...base, contextTokens: PIKACHU_COMPACT_FLOOR_TOKENS - 1 }), false);
  assert.equal(shouldCompactAfterDecision({ ...base, contextTokens: undefined }), false);
  assert.equal(shouldCompactAfterDecision({ ...base, canCompact: false }), false);
  assert.equal(shouldCompactAfterDecision({ ...base, contextTokens: 50_000, floor: 40_000 }), true);
});

const { dispatcherMayCall, dispatcherEditRefusal, DECIDER_ONLY_CAMP_TOOLS } = loadTs('src/shared/bossLane.ts');

test('the dispatcher may not call the decider-only Camp tools', () => {
  for (const t of ['ask_lime', 'answer_ask', 'create_card', 'merge', 'push_branch', 'friction_handled', 'save_opportunity']) assert.equal(dispatcherMayCall(t), false, t);
  for (const t of ['floor', 'dispatch', 'patch_card', 'send', 'restart_agent', 'interrupt_agent']) assert.equal(dispatcherMayCall(t), true, t);
  assert.ok(DECIDER_ONLY_CAMP_TOOLS.has('ask_lime'));
});

test('the dispatcher may patch routine card fields but not close, create or approve', () => {
  assert.match(dispatcherEditRefusal('task-create', { title: 'x' }), /Pikachu/);
  assert.match(dispatcherEditRefusal('task-patch', { id: 'c1', status: 'done' }), /Pikachu/);
  assert.match(dispatcherEditRefusal('task-patch', { id: 'c1', supersededBy: 'c2' }), /supersededBy/);
  assert.match(dispatcherEditRefusal('task-patch', JSON.stringify({ id: 'c1', status: 'done' })), /Pikachu/);
  assert.equal(dispatcherEditRefusal('task-patch', { id: 'c1', assignee: 'pikachu-worker', priority: 'high' }), null);
  assert.equal(dispatcherEditRefusal('task-patch', JSON.stringify({ id: 'c1', status: 'todo' })), null);
  assert.equal(dispatcherEditRefusal('task-patch', 'not json'), null);
});

test('Pichu launches with its small window unless one is configured', () => {
  const { compactAtFor, PICHU_COMPACT_AT } = loadTs('src/shared/bossLane.ts');
  assert.equal(compactAtFor(PICHU_ID, undefined), PICHU_COMPACT_AT);
  assert.equal(compactAtFor(PICHU_ID, 120_000), 120_000);
  assert.equal(compactAtFor('god', undefined), undefined);
});
