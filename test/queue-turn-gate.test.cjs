'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { insertIndexFor, holdForAutomatedTurn, AUTOMATED_TURN_WAIT_MS } = loadTs('src/shared/queueTurnGate.ts');
const { QUEUE_HOLDS } = loadTs('src/shared/queueHold.ts');
const { isInboxNudge } = loadTs('src/shared/hiveNudge.ts');

const NUDGE = 'You have new hive inbox message(s) - at least: x. Read your inbox, act on what is pending there, and file routine messages with hive-ack.';

test('a human message goes ahead of a pending nudge', () => {
  assert.equal(isInboxNudge(NUDGE), true, 'fixture must be a real nudge');
  const queue = [{ text: NUDGE }];
  assert.equal(insertIndexFor(queue, 'hello', isInboxNudge), 0);
});

test('a nudge appends behind a human message', () => {
  assert.equal(insertIndexFor([{ text: 'hello' }], NUDGE, isInboxNudge), 1);
});

test('human messages keep their order among themselves', () => {
  const queue = [{ text: 'one' }, { text: NUDGE }];
  assert.equal(insertIndexFor(queue, 'two', isInboxNudge), 1);
});

test('nothing outstanding means the gate is open', () => {
  assert.equal(holdForAutomatedTurn({ now: 1000 }), false);
});

test('after a nudge is typed the gate holds until the agent has worked', () => {
  assert.equal(holdForAutomatedTurn({ automatedSentAt: 1000, now: 6000 }), true);
  assert.equal(holdForAutomatedTurn({ automatedSentAt: 1000, workingSeenAt: 500, now: 6000 }), true, 'work seen before the send does not count');
  assert.equal(holdForAutomatedTurn({ automatedSentAt: 1000, workingSeenAt: 3000, now: 6000 }), false);
});

test('a turn that never starts cannot hold the queue forever', () => {
  assert.equal(holdForAutomatedTurn({ automatedSentAt: 1000, now: 1000 + AUTOMATED_TURN_WAIT_MS }), false);
});

test('the composer has a hold label for it', () => {
  assert.ok(QUEUE_HOLDS.includes('turn'));
});

const { createTurnGateTracker } = loadTs('src/shared/queueTurnGate.ts');
const isAutomated = isInboxNudge;

test('drain scenario: nudge typed, human message held until the turn ran, then released', () => {
  const gate = createTurnGateTracker();
  const queue = [{ text: NUDGE }];
  queue.splice(insertIndexFor(queue, 'hello', isAutomated), 0, { text: 'hello' });
  assert.equal(queue[0].text, 'hello', 'human goes first');
  // A nudge typed first (queue order irrelevant here): the human message must wait.
  gate.noteSent('a', true, 1000);
  assert.equal(gate.holds('a', 2000), true, 'idle window right after the nudge');
  gate.noteWorking('a', 3000);
  assert.equal(gate.holds('a', 4000), false, 'turn seen, queue moves on');
});

test('a human send clears an outstanding hold; agents are independent', () => {
  const gate = createTurnGateTracker();
  gate.noteSent('a', true, 1000);
  gate.noteSent('b', true, 1000);
  gate.noteSent('a', false, 1500);
  assert.equal(gate.holds('a', 2000), false);
  assert.equal(gate.holds('b', 2000), true);
});

const { createDrainTurnGate } = loadTs('src/shared/queueTurnGate.ts');
const { isWorkStartPrompt } = loadTs('src/shared/hiveNudge.ts');

test('the drain gate: nudge delivered holds the queue as turn until the agent works', () => {
  const gate = createDrainTurnGate((x) => isInboxNudge(x) || isWorkStartPrompt(x));
  const agent = { id: 'a', status: 'idle' };
  assert.equal(gate.holdFor('a', 1000), undefined);
  gate.delivered('a', NUDGE, 1000);
  gate.sample(agent, 2000);
  assert.equal(gate.holdFor('a', 2000), 'turn', 'idle sample does not release');
  gate.sample({ id: 'a', status: 'working' }, 3000);
  assert.equal(gate.holdFor('a', 3500), undefined);
});

test('the drain gate: a human message delivered clears the hold', () => {
  const gate = createDrainTurnGate(isInboxNudge);
  gate.delivered('a', NUDGE, 1000);
  gate.delivered('a', 'hello', 1100);
  assert.equal(gate.holdFor('a', 1200), undefined);
});