'use strict';

// Card 1910 (review 991846467 / dbdb5fdac#1): a refused pooled claim is kept only for the typed
// "already has a session" refusal of a live session; pool assignment keeps unfit cards out of the pool.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { PoolWakeRetry, settlePooledSpawn, POOL_REFUSAL_HAS_SESSION } = loadTs('src/main/poolWakeRetry.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

function retryWith(hasSession) {
  const calls = { released: [], scheduled: 0 };
  const retry = new PoolWakeRetry({
    now: () => 1000,
    schedule: () => { calls.scheduled += 1; },
    retry: () => {},
    hasSession: () => hasSession,
    releaseClaim: (agentId, claimId) => { calls.released.push([agentId, claimId]); return true; }
  });
  return { retry, calls };
}

const ALREADY = { ok: false, error: 'agent already has a session', refusalCode: POOL_REFUSAL_HAS_SESSION };

test('(a) a live session refused as already having a session keeps the pooled claim', async () => {
  const { retry, calls } = retryWith(true);
  const res = await settlePooledSpawn(retry, { poolClaimId: 'claim-1', hive: { id: 'ada' } }, async () => ALREADY);
  assert.equal(res.ok, false);
  assert.deepEqual(calls.released, [], 'the live session keeps its claim');
  assert.equal(retry.isHeld('ada'), false);
});

test('(b) a live session refused for any other reason releases the claim', async () => {
  const { retry, calls } = retryWith(true);
  await settlePooledSpawn(retry, { poolClaimId: 'claim-1', hive: { id: 'ada' } },
    async () => ({ ok: false, error: 'The pooled wake is no longer ready (closing time is active).', refusalCode: 'other' }));
  assert.deepEqual(calls.released, [['ada', 'claim-1']]);
  assert.equal(retry.isHeld('ada'), true);
});

test('(b) the reason text alone does not keep the claim: no typed code, release', async () => {
  const { retry, calls } = retryWith(true);
  await settlePooledSpawn(retry, { poolClaimId: 'claim-1', hive: { id: 'ada' } },
    async () => ({ ok: false, error: 'agent already has a session' }));
  assert.deepEqual(calls.released, [['ada', 'claim-1']]);
});

test('(c) a dying session refused as already having a session releases the claim', async () => {
  const { retry, calls } = retryWith(false);
  await settlePooledSpawn(retry, { poolClaimId: 'claim-1', hive: { id: 'ada' } }, async () => ALREADY);
  assert.deepEqual(calls.released, [['ada', 'claim-1']]);
  assert.equal(retry.isHeld('ada'), true);
});

// ---- pool assignment (review dbdb5fdac#1, card 1838)

const pool = (id, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium',
  createdAt: '2026-12-03T23:00:00Z', project: 'Pilot project', assignment: 'pool', kind: 'code', ...extra
});
const worker = (id, extra = {}) => ({
  id, dormant: true, restorable: true, role: 'Developer', kinds: ['code', 'research'], projects: ['Pilot project'], ...extra
});
const state = (workers) => ({ workers });

test('(a) a preferredAssignee lacking a needed capability is not given the card', () => {
  const card = pool('unity-card', { needs: ['unity'], preferredAssignee: 'ada' });
  const match = planPoolClaim([card], state([worker('ada'), worker('bea', { needs: ['unity'] })]));
  assert.ok(match, 'another capable worker takes it');
  assert.equal(match.assignee, 'bea');
  assert.equal(planPoolClaim([card], state([worker('ada')])), null, 'no capable worker: the card stays unclaimed');
});

test('(b) a non-array needs value keeps the card out of the pool', () => {
  for (const needs of ['unity', { unity: true }, 7]) {
    const card = pool(`bad-needs-${typeof needs}`, { needs });
    assert.equal(planPoolClaim([card], state([worker('ada', { needs: ['unity'] })])), null, JSON.stringify(needs));
    assert.equal(planPoolClaim([card], state([worker('ada')])), null, `no needs listed: ${JSON.stringify(needs)}`);
  }
});
