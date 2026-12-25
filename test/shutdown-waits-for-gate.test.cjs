'use strict';

/**
 * A Camp shutdown must not kill a batch gate suite mid-run.
 * The floor reads non-idle while a gate runs, no new gate starts once a shutdown is pending, and the quit waits.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { floorIdle, maintenanceReasons, RestartPending } = loadTs('src/main/restartPending.ts');
const { createShutdownGate } = loadTs('src/main/shutdownGate.ts');
const read = (rel) => readFileSync(path.join(__dirname, '..', rel), 'utf8');

const reasons = (gates) => maintenanceReasons({ mergesBy: [], autobuild: null, spawning: [], wrapUp: false, gates });

test('a gate suite in flight is a maintenance reason naming its branch', () => {
  assert.deepEqual(reasons(['lime/local']), ['A batch gate suite for lime/local is running.']);
  assert.deepEqual(reasons([]), []);
  assert.deepEqual(maintenanceReasons({ mergesBy: [], autobuild: null, spawning: [], wrapUp: false }), []);
});

test('the floor is not idle while a gate runs, and idle once it ends', () => {
  const work = (gates) => ({ working: [], inToolCall: [], maintenance: reasons(gates) });
  assert.equal(floorIdle(work(['master'])), false);
  assert.equal(floorIdle(work([])), true);
});

test('a pending shutdown does not fire while a gate runs, and the banner names its branch', () => {
  const fired = [];
  const sw = new RestartPending({ root: () => null, fire: (by, kind) => { fired.push(kind); return { ok: true }; }, released: () => {}, mailBoss: () => {}, log: () => {} });
  const gated = { working: [], inToolCall: [], maintenance: reasons(['master']) };
  sw.set('lime', [], gated, 'shutdown');
  assert.equal(fired.length, 0);
  assert.deepEqual(sw.state().waiting, ['A batch gate suite for master is running.']);
  assert.equal(sw.check({ working: [], inToolCall: [], maintenance: [] }), true);
  assert.deepEqual(fired, ['shutdown']);
});

const fakeHive = () => {
  const hive = { holds: new Set(), holdGateDrain: (o) => hive.holds.add(o), releaseGateDrain: (o) => hive.holds.delete(o) };
  return hive;
};

test('hold and release use one owner, so a repeated hold is a single release', () => {
  const hive = fakeHive();
  const gate = createShutdownGate(hive, async () => ({ ready: true }));
  gate.hold(); gate.hold();
  assert.deepEqual([...hive.holds], ['shutdown']);
  gate.release();
  assert.equal(hive.holds.size, 0);
});

test('drain runs the restart drain with the caller cancel check; force skips it', async () => {
  const calls = [];
  const gate = createShutdownGate(fakeHive(), async (at, isCancelled) => { calls.push({ at, cancelled: isCancelled() }); return { ready: true }; });
  assert.deepEqual(await gate.drain(false, () => true), { ready: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cancelled, true);
  assert.equal(await gate.drain(true, () => false), null);
  assert.equal(calls.length, 1, 'force never drains');
});

test('cancelling the pending switch keeps the hold once the shutdown wrap-up runs; the shutdown cancel releases it', () => {
  const hive = fakeHive();
  const gate = createShutdownGate(hive, async () => ({ ready: true }));
  let wrapUp = false;
  gate.hold();
  gate.releasePending(() => wrapUp);
  assert.equal(hive.holds.size, 0, 'no wrap-up: the pending cancel releases');
  gate.hold();
  wrapUp = true;
  gate.releasePending(() => wrapUp);
  assert.deepEqual([...hive.holds], ['shutdown'], 'wrap-up running: the pending cancel leaves the hold');
  gate.release();
  assert.equal(hive.holds.size, 0, 'the shutdown own cancel releases');
});

test('wiring: shutdown holds before wrap-up, drains before teardown, releases on cancel; pending holds and releases', () => {
  const pool = read('src/main/mainPool.ts');
  const shutdown = pool.slice(pool.indexOf('function shutdownCampNow('), pool.indexOf('function setRestartPending('));
  assert.match(shutdown, /shutdownGate\.hold\(\)/);
  assert.ok(shutdown.indexOf('shutdownGate.drain(') < shutdown.indexOf("teardownAndQuit('close')"), 'drain precedes teardown');
  assert.match(shutdown, /cancel: \(\) => \{[^}]*shutdownGate\.release\(\)/);
  assert.match(pool.slice(pool.indexOf('function setRestartPending('), pool.indexOf('export function currentFloorWork')), /shutdownGate\.hold\(\)/);
  assert.match(pool, /restartResumer\.waitGate\(isCancelled\)[\s\S]{0,120}restartResumer\.drainTools\(/, "the restart's waits, not a second drain");
  const floor = pool.slice(pool.indexOf('export function currentFloorWork'), pool.indexOf('export function parkQuietSessions'));
  assert.match(floor, /const gates = hive\.runningGates\(\)/);
  assert.equal(floor.match(/return \{ \.\.\.work,[^}]*gates \}/g)?.length, 2, 'the gate is on every reading, a busy floor too');
  assert.match(read('src/main/mainBoot.ts'), /released: \(\) => \{ shutdownGate\.releasePending\(\(\) => campShutdown\?\.label === 'shutdown'\)/);
});
