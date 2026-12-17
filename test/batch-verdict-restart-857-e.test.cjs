'use strict';

// Part 5 of the 857 batch-verdict restart tests (the in-flight gate marker and the drain); the contract and shared fixture are in the first part and test-support/batch-verdict-restart-857-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tick, SLOW_GATE_MS, settle, until, untilTrue, floor, used, skipped, heldFloor, controllerFixture, closeFixture, externalDrain, externalQuit } = require('../test-support/batch-verdict-restart-857-fixture.cjs');


// ── the in-flight gate marker and the drain ──────────────────────────────────────────────────────────────────────

test('the in-flight batch gate marker clears when the gate throws', async (t) => {
  const f = floor(t, { throwOn: 'w-a.txt', slowGateMs: SLOW_GATE_MS });
  const hive = f.newHive();
  assert.equal(hive.batchGateRun, null);
  hive.queue('w/a');
  await settle(hive);
  assert.equal(hive.marker?.branch, 'w/a', 'the marker named the branch while its gate ran');
  assert.equal(typeof hive.marker?.since, 'number');
  assert.equal(hive.batchGateRun, null, 'cleared in finally');
});

test('the gate drain hold clears and the lane resumes when the drain throws', async (t) => {
  const { hive, finishG1 } = heldFloor(t);
  let breakDrain;
  const drainGate = new Promise((resolve) => { breakDrain = resolve; });
  const { controller, calls } = controllerFixture(t, hive, { drain: async () => { await drainGate; throw new Error('drain broke'); } });
  const done = controller.request({});
  await untilTrue(() => hive.gateDrainHolds.has('restart'));
  await finishG1();
  breakDrain();
  const result = await done;
  assert.equal(result.ok, false);
  await until(() => [...hive.gateDrainHolds].length === 0 && !hive.quitting && hive.started.length >= 2);
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b']);
  assert.deepEqual(calls, [], 'no quit ran');
});

test('dismissing the close drain releases the lane', async (t) => {
  const { hive, finishG1, started, laneHeld } = heldFloor(t);
  await started();
  const { close, quits } = closeFixture(t, hive, { drain: async (_ms, isCancelled) => { await until(isCancelled); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; } });
  const confirmed = close.confirm();
  await untilTrue(() => hive.gateDrainHolds.has('close'));
  await finishG1();
  await untilTrue(laneHeld);
  assert.deepEqual([...hive.gateDrainHolds], ['close'], 'the close drain holds the lane');
  assert.deepEqual(hive.started, ['w/a'], 'held while the close drain waits');
  close.dismiss();
  await confirmed;
  assert.ok(await until(() => hive.started.length >= 2), 'the lane ran the queued card');
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b']);
  assert.deepEqual(quits, []);
});

test("releasing the close hold keeps a restart's hold on the lane", async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  const { close } = closeFixture(t, hive, { drain: async (_ms, isCancelled) => { await until(isCancelled); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; } });
  const confirmed = close.confirm();
  await untilTrue(() => hive.gateDrainHolds.has('close'));
  hive.holdGateDrain('restart');
  await finishG1();
  close.dismiss();
  await confirmed;
  assert.ok(await until(() => ![...hive.gateDrainHolds].includes('close')), 'the close hold released');
  assert.deepEqual([...hive.gateDrainHolds], ['restart']);
  assert.deepEqual(hive.started, ['w/a'], 'the restart still holds the lane');
});

test('a failed external restart quit releases the lane and clears the quit flags', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  const { run, logs, flags } = externalDrain(hive, { quit: () => { throw new Error('Could not park w for restart.'); } });
  const done = run().catch(() => 'rejected');
  await finishG1();
  assert.equal(await done, 'rejected');
  assert.equal(flags.quitting, false, 'allowQuit and externalRestartQuitting are cleared');
  assert.ok(logs.some((row) => row.kind === 'external-restart-quit-failed' && row.token === 'tok'));
  assert.ok(await until(() => hive.started.length >= 2), 'the lane ran the queued card');
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b'], 'the lane runs the queued card');
});

test('a park failure in the real external restart quit is caught and a later restart request is taken', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  let parks = 0;
  const { quitFor, flags, errors } = externalQuit(hive, { parkAndQuit: () => { parks += 1; if (parks === 1) throw new Error('Could not park w for restart.'); } });
  const first = quitFor({ token: 'one' });
  await finishG1();
  await first;
  assert.deepEqual(errors, ['Error: Could not park w for restart.']);
  assert.equal(flags.allowQuit, false);
  assert.equal(flags.externalRestartQuitting, false);
  await quitFor({ token: 'two' });
  assert.equal(parks, 2, 'the second request is not ignored');
  assert.equal(flags.allowQuit, true, 'the successful quit keeps allowQuit');
});
