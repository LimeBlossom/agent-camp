'use strict';

// Card 1916: a pooled claim handed to a headless agent-sdk worker is refused by the PTY spawn path ("routed to the
// SDK scheduler"). That refusal released the claim, so the card went back to the pool and another worker claimed it
// while the SDK wake was still working. The route is not a failure: the claim stays with the SDK worker.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { PoolWakeRetry, settlePooledSpawn } = loadTs('src/main/poolWakeRetry.ts');
const { SDK_AGENT_SPAWN_REFUSAL } = loadTs('src/main/agentSdkScheduler.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

function retryWith(t) {
  const calls = { released: [], scheduled: 0 };
  const retry = new PoolWakeRetry({
    now: () => 1000,
    schedule: () => { calls.scheduled++; },
    retry: () => {},
    hasSession: () => false,
    releaseClaim: (agentId, claimId) => { calls.released.push([agentId, claimId]); return true; }
  });
  return { retry, calls };
}

test('an SDK-routed refusal keeps the pooled claim: nothing is released, nothing is held', async () => {
  const { retry, calls } = retryWith();
  const res = await settlePooledSpawn(retry, { poolClaimId: 'claim-1', hive: { id: 'squirtle' } },
    async () => ({ ok: false, error: SDK_AGENT_SPAWN_REFUSAL }));
  assert.equal(res.ok, false);
  assert.deepEqual(calls.released, [], 'the claim is not returned to the pool');
  assert.equal(calls.scheduled, 0, 'no retry pass is scheduled for a worker the SDK scheduler runs');
  assert.equal(retry.isHeld('squirtle'), false);
});

test('a refusal for any other reason still releases the claim and holds the agent', async () => {
  const { retry, calls } = retryWith();
  await settlePooledSpawn(retry, { poolClaimId: 'claim-1', hive: { id: 'bulbasaur' } },
    async () => ({ ok: false, error: 'The pooled wake is no longer ready (closing time is active).' }));
  assert.deepEqual(calls.released, [['bulbasaur', 'claim-1']]);
  assert.equal(calls.scheduled, 1);
  assert.equal(retry.isHeld('bulbasaur'), true);
});

test('a claim kept by an SDK worker is never offered to another worker while it is assigned', () => {
  const PROJECT = 'PokeCamp';
  const card = {
    id: 'snip-x', title: 'x', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-12-05T00:00:00Z',
    project: PROJECT, assignment: 'pool', kind: 'code', assignee: 'squirtle-mx8ikxoy', claimId: 'claim-1'
  };
  const worker = (id) => ({ id, dormant: true, restorable: true, kinds: ['code'], projects: [PROJECT] });
  const state = { workers: [worker('charmander-mv1d931e'), worker('squirtle-mx8ikxoy')] };
  assert.equal(planPoolClaim([card], state), null, 'no other worker may claim it');
});
