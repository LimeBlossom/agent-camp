'use strict';

// Card 1898: the retry state is a seam, so the hold, the release and the retry pass are tested without Electron.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { PoolWakeRetry, settlePooledSpawn, poolWorkerOnHold, POOL_WAKE_RETRY_MS } = loadTs('src/main/poolWakeRetry.ts');

function fakes(releaseResult = true, live = false) {
  let t = 1_000_000;
  const calls = { release: [], scheduled: [], retry: 0 };
  const deps = {
    now: () => t,
    hasSession: () => live,
    schedule: (fn, ms) => calls.scheduled.push({ fn, ms }),
    retry: () => { calls.retry++; },
    releaseClaim: (agentId, claimId) => { calls.release.push([agentId, claimId]); return releaseResult; }
  };
  return { deps, calls, advance: (ms) => { t += ms; }, retry: new PoolWakeRetry(deps) };
}

test('item 2: a refused claim that could not be released sets no hold and schedules no retry', () => {
  const f = fakes(false);
  assert.equal(f.retry.refused('w1', 'c-1'), false);
  assert.equal(f.retry.isHeld('w1'), false, 'no hold when nothing was released');
  assert.equal(f.calls.scheduled.length, 0, 'no retry timer when nothing was released');
  assert.equal(f.retry.holdCount(), 0);
});

test('item 2: a released claim sets the hold and schedules the retry pass after it', () => {
  const f = fakes(true);
  assert.equal(f.retry.refused('w1', 'c-1'), true);
  assert.deepEqual(f.calls.release, [['w1', 'c-1']]);
  assert.equal(f.retry.isHeld('w1'), true);
  assert.equal(f.calls.scheduled.length, 1);
  assert.ok(f.calls.scheduled[0].ms > POOL_WAKE_RETRY_MS, 'the timer fires after the hold');
});

test('the retry pass fires after the hold expires, and the worker is free again', () => {
  const f = fakes(true);
  f.retry.refused('w1', 'c-1');
  f.advance(POOL_WAKE_RETRY_MS - 1);
  assert.equal(f.retry.isHeld('w1'), true, 'still held just before the window ends');
  f.advance(1);
  assert.equal(f.retry.isHeld('w1'), false, 'free once the window ends');
  f.calls.scheduled[0].fn();
  assert.equal(f.calls.retry, 1, 'the scheduled callback is the pool pass');
});

test('item 4: a successful spawn clears the hold', () => {
  const f = fakes(true);
  f.retry.refused('w1', 'c-1');
  f.retry.succeeded('w1');
  assert.equal(f.retry.isHeld('w1'), false);
  assert.equal(f.retry.holdCount(), 0);
});

test('item 4: a hold for an agent that is gone is pruned on the next pass', () => {
  const f = fakes(true);
  f.retry.refused('gone', 'c-1');
  f.retry.refused('kept', 'c-2');
  f.retry.prune((id) => id === 'kept');
  assert.equal(f.retry.holdCount(), 1);
  assert.equal(f.retry.isHeld('gone'), false);
  assert.equal(f.retry.isHeld('kept'), true);
});

test('item 1: every refused pooled spawn path releases the claim; a started one does not', async () => {
  const f = fakes(true);
  const opts = { poolClaimId: 'c-9', hive: { id: 'w9' } };
  for (const result of [{ ok: false, error: 'stale wake' }, { ok: false, error: 'boss pty held' }, { ok: false, error: 'restart pending' }, { ok: false, error: 'launch refused' }]) {
    const res = await settlePooledSpawn(f.retry, opts, async () => result);
    assert.deepEqual(res, result);
  }
  assert.equal(f.calls.release.length, 4, 'each refusal released its claim');
  await settlePooledSpawn(f.retry, opts, async () => ({ ok: true }));
  assert.equal(f.calls.release.length, 4, 'a started spawn is not released');
});

test('item 1: a plain spawn (no pooled claim) never touches the retry state', async () => {
  const f = fakes(true);
  await settlePooledSpawn(f.retry, { hive: { id: 'w9' } }, async () => ({ ok: false }));
  await settlePooledSpawn(f.retry, { poolClaimId: 'c', hive: undefined }, async () => ({ ok: false }));
  assert.equal(f.calls.release.length, 0);
});

test('item 3: a held worker is on hold for the pool, and a free one is not', () => {
  const base = { agentOnHold: false, paused: false, halted: false, autoDeliveryPaused: false, breakerLevel: 'healthy', wakeMode: 'normal' };
  assert.equal(poolWorkerOnHold({ ...base, held: false }), false);
  assert.equal(poolWorkerOnHold({ ...base, held: true }), true, 'a refused pooled wake holds the worker out of the pool');
  const f = fakes(true);
  f.retry.refused('w1', 'c-1');
  assert.equal(poolWorkerOnHold({ ...base, held: f.retry.isHeld('w1') }), true);
  f.advance(POOL_WAKE_RETRY_MS + 1);
  assert.equal(poolWorkerOnHold({ ...base, held: f.retry.isHeld('w1') }), false, 'released from the hold when it expires');
});

// Card 1902, item 2, narrowed by card 1910: only the typed 'has-session' refusal of a live worker keeps its claim.
test('item 2 (1902/1910): a typed has-session refusal from a live worker releases nothing and sets no hold', () => {
  const f = fakes(true, true);
  assert.equal(f.retry.refused('w1', 'c-1', 'has-session'), false);
  assert.deepEqual(f.calls.release, [], 'the claim is not released from a live worker');
  assert.equal(f.retry.isHeld('w1'), false);
  assert.equal(f.calls.scheduled.length, 0);
});

test('item 2 (1910): a refusal from a live worker with another code releases its claim', () => {
  const f = fakes(true, true);
  assert.equal(f.retry.refused('w1', 'c-1', 'other'), true);
  assert.deepEqual(f.calls.release, [['w1', 'c-1']]);
});

test('item 2 (1902/1910): a settled spawn refused with the typed has-session code keeps the live worker claim', async () => {
  const f = fakes(true, true);
  const res = await settlePooledSpawn(f.retry, { poolClaimId: 'c-1', hive: { id: 'w1' } }, async () => ({
    ok: false, error: 'The pooled wake is no longer ready (agent already has a session). Camp will check again on its next wake pass.',
    refusalCode: 'has-session'
  }));
  assert.equal(res.ok, false);
  assert.deepEqual(f.calls.release, [], 'no release for an already-running session');
  assert.equal(f.retry.holdCount(), 0);
});
