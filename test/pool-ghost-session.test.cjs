'use strict';

// Card camp-ghost-session-after-restart: a pooled PTY launch refused itself with 'agent already has a session'.
// The final launch check ran after the launch registered its own pty; and a record with no live process is no session.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { liveSessionOwners, otherLiveSession, poolWakeCondition } = loadTs('src/main/poolWakeRetry.ts');

const ready = { agentKnown: true, inRestorable: true, closing: false, restartPending: false, limitHeld: false, breakerLevel: 'healthy', wakeMode: 'normal', nextAssignment: 'pool', nextClaimMatches: true };

test('the launch\'s own pty registration is not another session', () => {
  assert.equal(otherLiveSession('bulba', 'bulba', [['bulba', 'bulba']], new Set(['bulba'])), false);
  assert.equal(poolWakeCondition({ ...ready, hasPty: otherLiveSession('bulba', 'bulba', [['bulba', 'bulba']], new Set()) }), undefined);
});

test('a pty record with no live process (a ghost after a restart) is not a session', () => {
  assert.equal(otherLiveSession('bulba', 'bulba-new', [['bulba-old', 'bulba']], new Set()), false);
});

test('a different pty of the same agent with a live process is a session', () => {
  const hasPty = otherLiveSession('bulba', 'bulba-new', [['bulba-old', 'bulba']], new Set(['bulba-old']));
  assert.equal(hasPty, true);
  assert.equal(poolWakeCondition({ ...ready, hasPty }), 'agent already has a session');
});

test('another agent\'s live pty is not this agent\'s session', () => {
  assert.equal(otherLiveSession('bulba', 'bulba', [['char', 'charmander']], new Set(['char'])), false);
});

test('a ghost pty record does not make its agent a live branch holder', () => {
  assert.deepEqual(liveSessionOwners([['grookey-old', 'grookey'], ['bulba', 'bulba']], new Set(['bulba'])), ['bulba']);
});

test('an agent with one live pty among dead ones is live, once', () => {
  assert.deepEqual(liveSessionOwners([['b1', 'bulba'], ['b2', 'bulba'], ['b3', 'bulba']], new Set(['b2', 'b3'])), ['bulba']);
});
