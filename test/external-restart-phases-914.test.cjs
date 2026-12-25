'use strict';

/**
 * Card task-20261224124135-914: tools/camp-restart waits for the gate without cutting it, replaces an in-app restart
 * that is still waiting, and tells the tool a cap that covers every lane's own bound.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { rig, pollTurn, turns, until, GATE } = require('../test-support/camp-restart-request-914.cjs');

const external = loadTs('src/main/campExternalRestart.ts');
const { waitForGate } = loadTs('src/main/restartResume.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const MIN = 60_000;
const CAP_MS = 95 * MIN;

/** The quit as mainStall wires it, over an injected gate and clock. */
function quitRig(over = {}) {
  const s = { now: 0, gate: GATE, quitting: false, allowQuit: false, holds: 0, cancels: 0, drains: 0, quits: 0, logs: [], errors: [], order: [] };
  const quit = external.createQuitForExternalRestart({
    capMs: CAP_MS,
    now: () => s.now,
    quitting: () => s.quitting || s.allowQuit,
    setExternalRestartQuitting: (v) => { s.quitting = v; },
    setAllowQuit: (v) => { s.allowQuit = v; },
    setHiveQuitting: () => {},
    watchdog: { armed: () => false, disarm: () => true },
    cancelShutdown: () => { s.cancels++; s.order.push('cancel'); },
    holdLane: () => { s.holds++; s.order.push('hold'); },
    releaseLane: () => { s.holds--; },
    drain: async () => { s.drains++; const { cancelled } = await waitForGate({ gate: () => s.gate, isCancelled: () => false, now: () => s.now, sleep: pollTurn }); return { capped: false, cancelled }; },
    log: (row) => s.logs.push(row),
    parkAndQuit: () => { s.quits++; s.order.push('quit'); },
    onError: (e) => s.errors.push(e),
    ...over
  });
  return { s, quit, rows: (kind) => s.logs.filter((row) => row.kind === kind) };
}

test('an external restart past 25 minutes does not cut the gate, and the pool runs meanwhile', async () => {
  const { s, quit } = quitRig();
  const done = quit({ token: 't1' });
  await until(() => s.drains === 1);
  s.now = 80 * MIN;
  await turns();
  assert.equal(s.quits, 0);
  assert.equal(s.allowQuit, false, 'allowQuit stops the pool, so it waits for the gate too');
  s.gate = null;
  await done;
  assert.equal(s.quits, 1);
  assert.equal(s.allowQuit, true);
});

test('a second external restart gets a drain row and starts no second drain', async () => {
  const { s, quit, rows } = quitRig();
  const done = quit({ token: 't1' });
  await until(() => s.drains === 1);
  s.now = 30 * MIN;
  await quit({ token: 't2' });
  assert.deepEqual(rows('external-restart-drain').map((row) => [row.token, row.capMs]), [['t1', CAP_MS], ['t2', CAP_MS - 30 * MIN]]);
  s.gate = null;
  await done;
  assert.equal(s.drains, 1);
  assert.equal(s.quits, 1);
});

test('an external restart replaces a waiting in-app restart, with one drain and no wrap-up', async () => {
  const app = rig();
  app.s.gate = GATE;
  await app.restarts.request('chief', {});
  await until(() => app.s.holds === 1);
  const ext = quitRig({ cancelShutdown: () => {
    assert.equal(ext.s.holds, 1, 'the lanes are held before the other restart lets go of them');
    app.restarts.cancel('external', 'replaced by an external restart');
  } });
  const done = ext.quit({ token: 't1' });
  await until(() => ext.s.drains === 1);
  assert.equal(app.restarts.current(), null);
  const cleared = app.rows('restart-cancelled');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].by, 'external');
  app.s.gate = null;
  ext.s.gate = null;
  await done;
  await turns();
  assert.deepEqual(ext.s.errors, []);
  assert.equal(ext.s.quits, 1);
  assert.deepEqual(app.s.wraps, []);
  assert.equal(app.s.fires, 0);
});

test('a failed external quit frees the lanes (existing test kept)', async () => {
  let fail = true;
  const { s, quit } = quitRig({ parkAndQuit: () => { if (fail) throw new Error('park failed'); s.quits++; } });
  s.gate = null;
  await quit({ token: 't1' });
  assert.equal(s.holds, 0);
  assert.equal(s.quitting || s.allowQuit, false);
  assert.equal(s.errors.length, 1);
  fail = false;
  await quit({ token: 't2' });
  assert.equal(s.quits, 1);
});

test("the external cap covers every lane's bound", () => {
  const hive = new HiveManager(() => '/fake/home');
  const cap = external.externalRestartCapMs(hive);
  assert.ok(external.EXTERNAL_DRAIN_SLACK_MS >= 5 * MIN);
  for (const bound of ['campSuiteJobBoundMs', 'gtSuiteJobBoundMs']) {
    assert.ok(hive[bound] > 0, bound);
    assert.ok(hive[bound] + external.EXTERNAL_DRAIN_SLACK_MS <= cap, `${bound} can outlast the external cap`);
  }
  // Read from the bounds, not copied: a longer lane raises the cap.
  assert.ok(external.externalRestartCapMs({ campSuiteJobBoundMs: 500 * MIN, gtSuiteJobBoundMs: MIN }) >= 500 * MIN + external.EXTERNAL_DRAIN_SLACK_MS);
});
