'use strict';

/** Card camp-low-disk-guard: what each free-space reading does to the stored crossing, the cache pass and the alert.
 *  One test per design row; the names are the design table's (hive/research/camp-low-disk-guard/design.md). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { until } = require('../test-support/wait.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { COMMAND, UNREADABLE, guardModule, guardRig } = require('../test-support/low-disk-fixture.cjs');

const HELD_CHECKS = 10;
const HUNG_SEND_TIMEOUT_MS = 50;
const MINUTE_MS = 60_000;

test('above both limits the guard runs no pass, holds nothing and alerts nobody', async (t) => {
  const w = guardRig(t);
  await w.settle(300);
  assert.deepEqual([w.passes, w.sends.length, w.informs.length, w.notices], [0, 0, 0, 0]);
  assert.equal(w.hold(300), null);
});

test('below the first limit each check runs one cache pass and alerts nobody', async (t) => {
  const w = guardRig(t);
  await w.settle(299);
  assert.deepEqual([w.passes, w.sends.length, w.informs.length], [1, 0, 0]);
  assert.equal(w.hold(299), null, 'the first limit holds no checkout');
  await w.settle(200);
  assert.equal(w.passes, 2);
});

test('no second cache pass starts while one is running', async (t) => {
  let end;
  const w = guardRig(t);
  w.deps.runCaches = () => { w.passes++; return new Promise((r) => { end = r; }); };
  await w.check(200);
  await w.check(200);
  assert.equal(w.passes, 1);
  end();
  await w.guard.settled();
  await w.check(200);
  assert.equal(w.passes, 2);
  end();
  await w.guard.settled();
});

test('a cache pass that fails or finds the scan slot busy does not stop the alert or the next pass', async (t) => {
  const w = guardRig(t);
  w.deps.runCaches = () => { w.passes++; return w.passes === 1 ? Promise.reject(new Error('no child')) : Promise.resolve(null); };
  for (const passes of [1, 2, 3]) {
    await w.settle(90);
    assert.equal(w.passes, passes);
  }
  assert.equal(w.sends.length, 1);
});

test('below the second limit the guard holds, runs a cache pass and alerts with the free space', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  assert.equal(w.passes, 1);
  assert.equal(w.sends.length, 1);
  const [{ argv, timeoutMs }] = w.sends;
  assert.equal(argv[0], COMMAND[0]);
  assert.match(argv[1], /\b90 GB\b/);
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, 'a send has a time limit');
  assert.equal(w.stored().level, 'hold');
  assert.equal(w.stored().alerted, true);
  assert.deepEqual([w.informs.length, w.notices], [0, 0], 'a delivered command needs no fallback');
});

test('hovering around the hold limit is one crossing', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  const { crossing } = w.stored();
  assert.ok(crossing);
  for (const gb of [105, 95, 109, 99]) {
    await w.settle(gb);
    assert.equal(w.stored().crossing, crossing, `${gb} GB`);
    assert.ok(w.hold(gb), `${gb} GB still holds`);
  }
  assert.equal(w.sends.length, 1);
  await w.settle(110);
  assert.equal(w.stored().level, 'ok');
  assert.equal(w.hold(110), null);
  assert.equal(w.hold(105), null, 'the 10 GB margin belongs to an open crossing only');
});

test('a second drop after recovery alerts again', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  const first = w.stored().crossing;
  await w.settle(110);
  assert.ok(!w.stored().alerted, 'recovery clears the alert flag');
  await w.settle(90);
  assert.equal(w.sends.length, 2);
  assert.notEqual(w.stored().crossing, first);
});

test('a drop after an unreadable reading and a recovery sends a new alert', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  await w.settle(NaN);
  await w.settle(500);
  await w.settle(90);
  assert.equal(w.sends.length, 2);
});

test('an unreadable reading inside a crossing does not cause a second alert', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  const { crossing } = w.stored();
  await w.settle(NaN);
  await w.settle(90);
  assert.equal(w.sends.length, 1);
  assert.equal(w.stored().crossing, crossing);
});

test('an unreadable reading at a check runs no pass and leaves the stored state alone', async (t) => {
  for (const [name, free] of UNREADABLE) {
    const w = guardRig(t);
    w.free = free;
    await w.settle();
    assert.deepEqual([w.passes, w.sends.length, w.informs.length], [0, 0, 0], name);
    assert.equal(w.kinds('low-disk-unreadable'), 1, name);
    assert.notEqual(w.raw() && w.stored().level, 'hold', name);

    await w.settle(90);
    const before = w.raw();
    const passes = w.passes;
    w.free = free;
    await w.settle();
    await w.settle();
    assert.equal(w.raw(), before, name);
    assert.equal(w.passes, passes, name);
    assert.equal(w.kinds('low-disk-unreadable'), 2, `${name}: one row per run of unreadable checks`);
  }
});

test('a restart while held keeps the hold and sends no second alert', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  const { crossing } = w.stored();
  w.restart();
  assert.ok(w.hold(105), 'the open crossing still holds before the first check');
  await w.settle(90);
  assert.equal(w.sends.length, 1);
  assert.equal(w.stored().crossing, crossing);
});

test('an alert cut off by a restart is sent again', async (t) => {
  const w = guardRig(t, { manual: true });
  await w.check(90);
  w.restart();
  await w.check(90);
  assert.equal(w.sends.length, 2);
  for (const s of w.sends) s.exit(true);
  await w.guard.settled();
  assert.equal(w.stored().alerted, true);
});

test('the first check runs at launch, before checkMinutes passes', async (t) => {
  const w = guardRig(t, { free: 90, lowDisk: { alertCommand: COMMAND, checkMinutes: 7 } });
  w.guard.start();
  await until(() => w.timers.length === 1);
  assert.equal(w.stored().level, 'hold', 'checked with no timer fired');
  assert.equal(w.timers[0].ms, 7 * MINUTE_MS);
  w.lowDisk = { alertCommand: COMMAND, checkMinutes: 2 };
  w.free = 500;
  w.timers[0].fn();
  await until(() => w.timers.length === 2);
  assert.equal(w.stored().level, 'ok', 'the timer runs a check');
  assert.equal(w.timers[1].ms, 2 * MINUTE_MS, 'a changed interval applies from the next check');
});

test('Camp starts the guard at launch and the pool pass lifts low-disk waits', () => {
  const source = indexSource();
  assert.match(source, /(?<!function )\bstartLowDiskGuard\(/);
  assert.match(source, /hive\.liftLowDiskWaits\(\)/);
  assert.match(source, /hive\.lowDiskDeps\.settings = \(\) => readConfigField\('lowDisk'\)/, 'a checkout decides from config.json');
  const standup = source.slice(source.indexOf('function sendOpsStandup('), source.indexOf('function sendOpsStandupWith('));
  assert.match(standup, /\blowDisk\b/, 'the standup scan is given the lowDisk settings');
});

test('a corrupt low-disk.json is treated as ok and the next reading decides', async (t) => {
  for (const text of ['{"level":"ho', '[]', 'null', '{"level":7}']) {
    const w = guardRig(t);
    fs.writeFileSync(w.file, text);
    assert.equal(w.hold(105), null, text);
    await w.settle(105);
    assert.equal(w.sends.length, 0, text);
    await w.settle(90);
    assert.equal(w.stored().level, 'hold', text);
    assert.equal(w.sends.length, 1, text);
  }
});

test('disabling the guard while held closes the crossing and lifts every wait', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  w.lowDisk = { alertCommand: COMMAND, enabled: false };
  const { passes, lifts } = w;
  assert.equal(w.hold(90), null, 'the next checkout goes through before any check');
  await w.settle(90);
  assert.equal(w.stored().level, 'ok');
  assert.ok(w.lifts > lifts, 'the check lifts the waits');
  assert.deepEqual([w.passes, w.sends.length], [passes, 1]);
});

test('a drive too full to store the crossing still gets its cache pass, one alert and its lifts', async (t) => {
  const w = guardRig(t);
  fs.mkdirSync(`${w.file}.tmp`); // every write of the state fails
  for (let i = 0; i < HELD_CHECKS; i++) await w.settle(90);
  assert.deepEqual([w.passes, w.sends.length, w.lifts], [HELD_CHECKS, 1, HELD_CHECKS]);
  assert.equal(w.stored(), null, 'nothing was stored');
  fs.rmdirSync(`${w.file}.tmp`);
  await w.settle(90);
  assert.deepEqual([w.stored().level, w.stored().alerted, w.sends.length], ['hold', true, 1], 'the next check stores the same crossing');
});

test('a Boss inform that keeps failing repeats no Notification', async (t) => {
  const w = guardRig(t, { lowDisk: {} });
  w.deps.informBoss = () => { throw new Error('ENOSPC'); };
  for (let i = 0; i < HELD_CHECKS; i++) await w.settle(90);
  assert.equal(w.notices, 1);
});

test('settings that cannot be read keep the timer ticking', async (t) => {
  const w = guardRig(t);
  w.deps.settings = () => { throw new Error('config.json unreadable'); };
  w.guard.start();
  await until(() => w.timers.length === 1);
  assert.equal(w.timers[0].ms, 5 * MINUTE_MS);
  w.deps.settings = () => w.lowDisk;
  w.free = 90;
  w.timers[0].fn();
  await until(() => w.timers.length === 2);
  assert.equal(w.stored().level, 'hold');
});

test('disabling the guard keeps its timer ticking', async (t) => {
  const w = guardRig(t, { lowDisk: { alertCommand: COMMAND, enabled: false }, free: 90 });
  w.guard.start();
  await until(() => w.timers.length === 1);
  assert.equal(w.sends.length, 0);
  w.lowDisk = { alertCommand: COMMAND };
  w.timers[0].fn();
  await until(() => w.timers.length === 2);
  assert.equal(w.sends.length, 1);
});

test('every check lifts the waits its reading ends', async (t) => {
  const w = guardRig(t);
  for (const gb of [90, NaN, 500]) {
    const { lifts } = w;
    await w.check(gb);
    assert.ok(w.lifts > lifts, String(gb));
  }
});

test('ten held checks during one slow send start one send', async (t) => {
  const w = guardRig(t, { manual: true });
  for (let i = 0; i < HELD_CHECKS; i++) await w.check(90);
  assert.equal(w.sends.length, 1);
  assert.ok(!w.stored().alerted, 'not alerted until the command exits 0');
  w.sends[0].exit(true);
  await w.guard.settled();
  assert.equal(w.stored().alerted, true);
  await w.settle(90);
  assert.equal(w.sends.length, 1);
});

test('a hung alert command is killed and retried', async (t) => {
  const w = guardRig(t);
  const { runAlertCommand } = guardModule();
  let runs = 0;
  w.lowDisk = { alertCommand: [process.execPath, '-e', 'setInterval(() => {}, 1000)', '{message}'] };
  w.deps.runCommand = (argv) => { runs++; return runAlertCommand(argv, HUNG_SEND_TIMEOUT_MS); };
  await w.settle(90);
  assert.ok(!w.stored().alerted);
  await w.settle(90);
  assert.equal(runs, 2);
});

test('the alert command counts as delivered only on exit 0', async () => {
  const { runAlertCommand } = guardModule();
  const node = (code) => [process.execPath, '-e', code];
  await runAlertCommand(node('process.exit(0)'), MINUTE_MS);
  await assert.rejects(runAlertCommand(node('process.exit(3)'), MINUTE_MS));
  await assert.rejects(runAlertCommand(['/nonexistent/post'], MINUTE_MS));
});

/** Crossing A's send is in flight while the drive recovers and drops again, which opens crossing B. */
async function crossingBDuringSendOfA(t) {
  const w = guardRig(t, { manual: true });
  await w.check(90);
  const a = w.stored().crossing;
  await w.check(500);
  await w.check(90);
  assert.notEqual(w.stored().crossing, a, 'B is a new crossing');
  assert.equal(w.sends.length, 1, 'B starts no send while A is sending');
  return w;
}

test('crossing B opens before the send of crossing A exits 0: B stays unalerted and the next check sends its alert', async (t) => {
  const w = await crossingBDuringSendOfA(t);
  w.sends[0].exit(true);
  await w.guard.settled();
  assert.ok(!w.stored().alerted);
  await w.check(90);
  assert.equal(w.sends.length, 2);
  w.sends[1].exit(true);
  await w.guard.settled();
  assert.equal(w.stored().alerted, true);
});

test('crossing B opens before the send of crossing A fails: no fallback counts for B and the next check sends its alert', async (t) => {
  const w = await crossingBDuringSendOfA(t);
  w.sends[0].exit(false);
  await w.guard.settled();
  assert.ok(!w.stored().fallbackSent);
  await w.check(90);
  assert.equal(w.sends.length, 2);
  w.sends[1].exit(false);
  await w.guard.settled();
  assert.equal(w.stored().fallbackSent, true, "B's own failure sends B's fallback");
});

test('a crossing id is never reissued after the state file is lost', async (t) => {
  const w = guardRig(t);
  await w.settle(90);
  const { crossing } = w.stored();
  fs.rmSync(w.file);
  w.restart();
  await w.settle(90);
  assert.notEqual(w.stored().crossing, crossing);
});

test('a send that exits after recovery changes no stored flag', async (t) => {
  for (const ok of [true, false]) {
    const w = guardRig(t, { manual: true });
    await w.check(90);
    await w.check(500);
    const before = w.raw();
    w.sends[0].exit(ok);
    await w.guard.settled();
    assert.equal(w.raw(), before, `exit ${ok ? 0 : 1}`);
  }
});

test('three failed alert sends then a success make four command runs and one fallback', async (t) => {
  const w = guardRig(t, { manual: true });
  for (const ok of [false, false, false, true]) {
    await w.check(90);
    w.sends.at(-1).exit(ok);
    await w.guard.settled();
    assert.equal(w.informs.length, 1);
  }
  await w.settle(90);
  assert.equal(w.sends.length, 4);
  assert.deepEqual([w.informs.length, w.notices, w.kinds('low-disk-alert-fallback')], [1, 1, 1]);
});

test('with no alert command ten held checks inform the Boss once', async (t) => {
  for (const alertCommand of [undefined, ['post'], 'post {message}']) {
    const w = guardRig(t, { lowDisk: { alertCommand } });
    for (let i = 0; i < HELD_CHECKS; i++) await w.settle(90);
    assert.deepEqual([w.sends.length, w.informs.length, w.notices, w.kinds('low-disk-alert-fallback')], [0, 1, 1, 1], String(alertCommand));
    assert.match(w.informs[0].subject + w.informs[0].body, /\b90 GB\b/);
  }
});

test('a fallback inform that throws is retried at the next check', async (t) => {
  const w = guardRig(t, { lowDisk: {} });
  let tries = 0;
  w.deps.informBoss = () => { if (++tries === 1) throw new Error('outbox full'); };
  await w.settle(90);
  await w.settle(90);
  await w.settle(90);
  assert.equal(tries, 2);
});

test('with no alert command a second crossing informs the Boss again', async (t) => {
  const w = guardRig(t, { lowDisk: {} });
  for (const gb of [90, 500, 90]) await w.settle(gb);
  assert.equal(w.informs.length, 2);
});

test('a failed Notification does not stop the Boss inform', async (t) => {
  const w = guardRig(t, { lowDisk: {} });
  w.deps.notify = () => { throw new Error('no display'); };
  await w.settle(90);
  await w.settle(90);
  assert.equal(w.informs.length, 1);
});
