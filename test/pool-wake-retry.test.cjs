'use strict';

// Card 1895: a pooled wake refused at start must name its condition and must be retried, never left
// sessionless with an open todo card.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { poolWakeCondition, releasablePoolClaim, POOL_WAKE_RETRY_MS, poolClaimReleasePatch } = loadTs('src/main/poolWakeRetry.ts');

const ready = () => ({
  agentKnown: true, archived: false, inRestorable: true, hasPty: false, closing: false, restartPending: false,
  onHold: false, paused: false, halted: false, autoDeliveryPaused: false, limitHeld: false,
  breakerLevel: 'healthy', wakeMode: 'normal', nextAssignment: 'pool', nextClaimMatches: true,
  nextHeldAnswer: false, nextBacklogged: false, nextSuperseded: false, nextOpenAsk: false
});

test('a ready pooled wake has no refusal condition', () => {
  assert.equal(poolWakeCondition(ready()), undefined);
});

test('each refusal names its own condition, the first one that fails', () => {
  const cases = [
    ['agentKnown', 'agent is not registered'],
    ['inRestorable', 'agent is not in the restorable roster'],
    ['restartPending', 'Camp restart is pending'],
    ['limitHeld', 'agent is held by a usage limit'],
    ['breakerLevel', 'circuit breaker is open, not healthy'],
    ['wakeMode', 'wake mode is closing, not normal'],
    ['nextAssignment', 'the next open card is not a pool card'],
    ['nextClaimMatches', 'the next open card is not this pooled claim'],
    ['nextOpenAsk', 'the next open card has an open question']
  ];
  for (const [key, text] of cases) {
    const bad = { ...ready(), [key]: key === 'breakerLevel' ? 'open' : key === 'wakeMode' ? 'closing' : key === 'nextAssignment' ? 'manual' : (key === 'agentKnown' || key === 'inRestorable' || key === 'nextClaimMatches') ? false : true };
    const reason = poolWakeCondition(bad);
    assert.equal(typeof reason, 'string', key);
    assert.match(reason, new RegExp(text.replace(/[()]/g, '\\$&')), `${key} -> ${reason}`);
  }
});

test('the first failing condition wins when several fail', () => {
  assert.match(poolWakeCondition({ ...ready(), restartPending: true, inRestorable: false }), /not in the restorable roster/);
  assert.match(poolWakeCondition({ ...ready(), restartPending: true, limitHeld: true }), /restart is pending/);
});

test('a refused claim whose worker is still excluded is never re-claimed (the stuck state)', () => {
  const card = { id: 'c1', title: 'c1', status: 'todo', dependsOn: [], priority: 'medium', createdAt: '2026-12-05T10:00:00Z',
    project: 'PokeCamp', assignment: 'pool', kind: 'code', assignee: 'ada', claimId: 'x1' };
  const state = { workers: [{ id: 'ada', dormant: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'], role: 'Developer' }] };
  assert.equal(planPoolClaim([card], state), null);
});

test('after a refused pooled wake releases its claim, the next pass claims the card again and the worker spawns', () => {
  const card = { id: 'c1', title: 'c1', status: 'todo', dependsOn: [], priority: 'medium', createdAt: '2026-12-05T10:00:00Z',
    project: 'PokeCamp', assignment: 'pool', kind: 'code', assignee: 'ada', claimId: 'x1' };
  assert.equal(releasablePoolClaim(card, 'ada', 'x1'), true);
  const released = { ...card, ...poolClaimReleasePatch() };
  const state = { workers: [{ id: 'ada', dormant: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'], role: 'Developer' }] };
  const again = planPoolClaim([released], state);
  assert.ok(again, 'the card is claimable again');
  assert.equal(again.assignee, 'ada');
});

test('a claim is released only while it is todo and still the same claim', () => {
  const card = { id: 'c1', status: 'todo', assignment: 'pool', assignee: 'ada', claimId: 'x1' };
  assert.equal(releasablePoolClaim({ ...card, claimId: 'other' }, 'ada', 'x1'), false, 'a newer claim is not ours to release');
  assert.equal(releasablePoolClaim({ ...card, assignee: 'bea' }, 'ada', 'x1'), false);
  assert.equal(releasablePoolClaim({ ...card, status: 'doing' }, 'ada', 'x1'), false, 'a card the worker started is not released');
});

test('the retry interval is a bounded timer', () => {
  assert.ok(POOL_WAKE_RETRY_MS >= 5000 && POOL_WAKE_RETRY_MS <= 120000, String(POOL_WAKE_RETRY_MS));
});
