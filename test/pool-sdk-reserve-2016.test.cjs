'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { noProgressReasonFor } = loadTs('src/main/quotaWatch.ts');

function poolCard(overrides = {}) {
  return {
    id: 'card-1',
    title: 'Pooled card',
    status: 'todo',
    assignment: 'pool',
    project: 'poke-camp',
    kind: 'code',
    priority: 'medium',
    deps: [],
    ...overrides
  };
}

function worker(id, overrides = {}) {
  return {
    id,
    role: 'builder',
    kinds: ['code'],
    projects: ['poke-camp'],
    needs: [],
    dormant: true,
    restorable: true,
    live: false,
    startInFlight: false,
    wakingMail: false,
    onHold: false,
    quotaHeld: false,
    ...overrides
  };
}

test('reserve set: pool skips the SDK worker (onHold) and assigns another eligible worker', () => {
  const card = poolCard();
  const proposal = planPoolClaim([card], {
    closingTime: false,
    restartPending: false,
    workers: [
      worker('squirtle', { onHold: true }),
      worker('bulbasaur', { onHold: false })
    ],
    canLaunch: () => true
  });
  assert.ok(proposal, 'expected a proposal for the non-held worker');
  assert.equal(proposal.assignee, 'bulbasaur');
});

test('reserve cleared: SDK worker is eligible again when not on hold', () => {
  const card = poolCard();
  const proposal = planPoolClaim([card], {
    closingTime: false,
    restartPending: false,
    workers: [
      worker('squirtle', { onHold: false })
    ],
    canLaunch: () => true
  });
  assert.ok(proposal, 'expected a proposal for the SDK worker once reserve is cleared');
  assert.equal(proposal.assignee, 'squirtle');
});

test('reserve-held SDK worker does not trigger noProgressReasonFor stall notice', () => {
  const reason = noProgressReasonFor({
    enrolled: true,
    reserveHeld: true,
    provider: 'claude-agent-sdk',
    hasUsage: false,
    last: { at: 1000, error: 'credits reserved for merge-review' },
    wake: { startedAt: 1000 },
    now: 120_000,
    stallMs: 60_000
  });
  assert.equal(reason, undefined);
});

test('non-reserve-held SDK worker still triggers noProgressReasonFor stall notice', () => {
  const reason = noProgressReasonFor({
    enrolled: true,
    reserveHeld: false,
    provider: 'claude-agent-sdk',
    hasUsage: false,
    last: { at: 1000, error: 'some wake failure' },
    wake: { startedAt: 1000 },
    now: 120_000,
    stallMs: 60_000
  });
  assert.ok(reason, 'expected a stall reason when not reserve-held');
});
