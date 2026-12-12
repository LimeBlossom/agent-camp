'use strict';

// Card 1926: a pooled claim routed to the SDK scheduler (card 1916) must be bounded: if the SDK scheduler
// never starts a session on the card within a deadline (or reports its own refusal), release the claim
// through the normal refusal path so the pool claims it again. Keep 1916's guarantee while live.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const {
  PoolWakeRetry,
  settlePooledSpawn,
  POOL_WAKE_RETRY_MS,
  SDK_ROUTE_START_DEADLINE_MS
} = loadTs('src/main/poolWakeRetry.ts');
const { SDK_AGENT_SPAWN_REFUSAL } = loadTs('src/main/agentSdkScheduler.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

function makeHarness(opts = {}) {
  let now = 1_000_000;
  const calls = { released: [], scheduled: [], retry: 0 };
  let sdkLive = opts.sdkLive ?? false;
  let sdkRefused = opts.sdkRefused ?? false;
  const releaseResult = opts.releaseResult ?? true;
  const retry = new PoolWakeRetry({
    now: () => now,
    schedule: (fn, ms) => { calls.scheduled.push({ fn, ms }); },
    retry: () => { calls.retry++; },
    hasSession: () => false,
    releaseClaim: (agentId, claimId) => {
      calls.released.push([agentId, claimId]);
      return releaseResult;
    },
    sdkSessionLive: (agentId, claimId) => (typeof sdkLive === 'function' ? sdkLive(agentId, claimId) : sdkLive),
    sdkRefused: (agentId, sinceMs) => (typeof sdkRefused === 'function' ? sdkRefused(agentId, sinceMs) : sdkRefused)
  });
  return {
    retry,
    calls,
    advance: (ms) => { now += ms; },
    setSdkLive: (v) => { sdkLive = v; },
    setSdkRefused: (v) => { sdkRefused = v; }
  };
}

test('SDK_ROUTE_START_DEADLINE_MS is a bounded positive interval', () => {
  assert.equal(typeof SDK_ROUTE_START_DEADLINE_MS, 'number');
  assert.ok(SDK_ROUTE_START_DEADLINE_MS >= 5000 && SDK_ROUTE_START_DEADLINE_MS <= 60_000,
    String(SDK_ROUTE_START_DEADLINE_MS));
});

test('SDK-routed claim is kept initially, then released through the normal refusal path if no SDK session starts by the deadline', async () => {
  const h = makeHarness({ sdkLive: false });
  const res = await settlePooledSpawn(
    h.retry,
    { poolClaimId: 'claim-1', hive: { id: 'squirtle' } },
    async () => ({ ok: false, error: SDK_AGENT_SPAWN_REFUSAL })
  );
  assert.equal(res.ok, false);
  assert.deepEqual(h.calls.released, [], 'claim is kept while waiting for the SDK scheduler');
  assert.equal(h.retry.isHeld('squirtle'), false);
  assert.equal(h.calls.scheduled.length, 1, 'a deadline timer is scheduled');
  assert.equal(h.calls.scheduled[0].ms, SDK_ROUTE_START_DEADLINE_MS);

  // Deadline fires with no live SDK session on the card -> normal refusal path releases claim, holds worker, schedules retry.
  h.advance(SDK_ROUTE_START_DEADLINE_MS);
  h.calls.scheduled[0].fn();
  assert.deepEqual(h.calls.released, [['squirtle', 'claim-1']]);
  assert.equal(h.retry.isHeld('squirtle'), true);
  assert.equal(h.calls.scheduled.length, 2, 'retry pass is scheduled after release');
  assert.ok(h.calls.scheduled[1].ms > POOL_WAKE_RETRY_MS);
  h.calls.scheduled[1].fn();
  assert.equal(h.calls.retry, 1);

  // Once released, another worker in the pool can claim the card.
  const releasedCard = {
    id: 'snip-1926', title: 'x', status: 'todo', dependsOn: [], priority: 'high',
    createdAt: '2026-12-05T00:00:00Z', project: 'PokeCamp', assignment: 'pool', kind: 'code'
  };
  const nextClaim = planPoolClaim([releasedCard], {
    workers: [{ id: 'charmander', dormant: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'] }]
  });
  assert.equal(nextClaim?.assignee, 'charmander');
});

test('1916 guarantee: claim is still kept if the SDK session is live on the card when the deadline fires', async () => {
  const h = makeHarness({ sdkLive: true });
  await settlePooledSpawn(
    h.retry,
    { poolClaimId: 'claim-1', hive: { id: 'squirtle' } },
    async () => ({ ok: false, error: SDK_AGENT_SPAWN_REFUSAL })
  );
  assert.equal(h.calls.scheduled.length, 1);

  h.advance(SDK_ROUTE_START_DEADLINE_MS);
  h.calls.scheduled[0].fn();
  assert.deepEqual(h.calls.released, [], 'live SDK session keeps its claim');
  assert.equal(h.retry.isHeld('squirtle'), false, 'worker is not held while SDK session is live');
  assert.equal(h.calls.scheduled.length, 1, 'no retry pass is scheduled');
});

test('SDK scheduler reporting its own refusal releases the pending claim immediately', async () => {
  const h = makeHarness({ sdkLive: false });
  await settlePooledSpawn(
    h.retry,
    { poolClaimId: 'claim-1', hive: { id: 'squirtle' } },
    async () => ({ ok: false, error: SDK_AGENT_SPAWN_REFUSAL })
  );
  assert.deepEqual(h.calls.released, []);

  h.retry.sdkRefused('squirtle');
  assert.deepEqual(h.calls.released, [['squirtle', 'claim-1']]);
  assert.equal(h.retry.isHeld('squirtle'), true);
  assert.equal(h.calls.scheduled.length, 2, 'retry pass scheduled on refusal');

  // If the original deadline timer fires later, it is a no-op (already settled).
  h.advance(SDK_ROUTE_START_DEADLINE_MS);
  h.calls.scheduled[0].fn();
  assert.deepEqual(h.calls.released, [['squirtle', 'claim-1']]);
});

test('immediate SDK refusal during spawn settlement releases the claim right away', async () => {
  const h = makeHarness({ sdkLive: false, sdkRefused: true });
  await settlePooledSpawn(
    h.retry,
    { poolClaimId: 'claim-1', hive: { id: 'squirtle' } },
    async () => ({ ok: false, error: SDK_AGENT_SPAWN_REFUSAL })
  );
  assert.deepEqual(h.calls.released, [['squirtle', 'claim-1']]);
  assert.equal(h.retry.isHeld('squirtle'), true);
  assert.equal(h.calls.scheduled.length, 1);
  assert.ok(h.calls.scheduled[0].ms > POOL_WAKE_RETRY_MS);
});

test('deadline firing after the card already started (releaseClaim false) sets no hold and schedules no retry', async () => {
  const h = makeHarness({ sdkLive: false, releaseResult: false });
  await settlePooledSpawn(
    h.retry,
    { poolClaimId: 'claim-1', hive: { id: 'squirtle' } },
    async () => ({ ok: false, error: SDK_AGENT_SPAWN_REFUSAL })
  );
  h.advance(SDK_ROUTE_START_DEADLINE_MS);
  h.calls.scheduled[0].fn();
  assert.deepEqual(h.calls.released, [['squirtle', 'claim-1']]);
  assert.equal(h.retry.isHeld('squirtle'), false);
  assert.equal(h.calls.scheduled.length, 1);
});
