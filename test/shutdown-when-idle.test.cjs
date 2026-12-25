'use strict';

/**
 * Shut down when idle: the restart-pending switch with kind 'shutdown'. It holds new work and
 * waits for the floor exactly as a restart does; at idle Camp quits instead of relaunching.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { RestartPending, restartPendingRefusal, spawnHeldByRestart, restartPendingLines, RESTART_PENDING_FILE } = loadTs('src/main/restartPending.ts');
const { restartPendingStatus } = loadTs('src/shared/restartPendingStatus.ts');
const { validateCampRestart } = loadTs('src/main/campRestart.ts');
const { restartPendingBody } = loadTs('src/main/phone.ts');

const read = (rel) => readFileSync(path.join(__dirname, '..', rel), 'utf8');
const card = (id, status = 'todo', assignee = 'bulba') => ({ id, title: 'Title ' + id, assignee, status, dependsOn: [] });
const idleWork = () => ({ working: [], inToolCall: [], maintenance: [] });
const busyWork = () => ({ working: [{ agentId: 'bulba', cards: ['a'] }], inToolCall: [], maintenance: [] });

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-when-idle-'));
  t.after(() => rmTree(root));
  const fired = [];
  const released = [];
  const mail = [];
  const log = [];
  const sw = new RestartPending({
    root: () => root,
    fire: (by, kind) => { fired.push({ by, kind }); return { ok: true }; },
    released: () => released.push(true),
    mailBoss: (subject, body) => mail.push({ subject, body }),
    log: (event) => log.push(event),
    now: () => new Date('2026-12-06T05:00:00.000Z')
  });
  return { root, sw, fired, released, mail, log };
}

test('a shutdown switch holds new work the same way a restart does', (t) => {
  const { sw } = harness(t);
  const res = sw.set('lime', [card('a', 'doing', 'bulba'), card('b')], busyWork(), 'shutdown');
  assert.equal(res.ok, true);
  assert.equal(sw.state().kind, 'shutdown');
  assert.equal(sw.isOn(), true);
  assert.ok(restartPendingRefusal(sw.state(), 'b', { status: 'doing' }, [card('b')]), 'a queued card may not start');
});

test('a pending shutdown blocks a dormant start the way a pending restart does', (t) => {
  const { sw } = harness(t);
  sw.set('lime', [], busyWork(), 'shutdown');
  assert.ok(spawnHeldByRestart(sw.state(), { hasMail: true, cards: [] }) !== null, 'card 2239: mail waits too');
  assert.ok(spawnHeldByRestart(sw.state(), { hasMail: false, cards: [card('c')] }) !== null, 'a dormant todo-only start is held');
});

test('cancel releases a pending shutdown without firing it', (t) => {
  const { sw, fired, released } = harness(t);
  sw.set('lime', [], busyWork(), 'shutdown');
  assert.equal(sw.cancel('lime'), true);
  assert.equal(sw.isOn(), false);
  assert.equal(released.length, 1, 'held work is released');
  sw.check(idleWork());
  assert.deepEqual(fired, [], 'a cancelled shutdown never fires');
});

test('an idle floor fires the shutdown, not a restart', (t) => {
  const { sw, fired, log } = harness(t);
  sw.set('lime', [], busyWork(), 'shutdown');
  assert.equal(sw.check(idleWork()), true);
  assert.deepEqual(fired, [{ by: 'lime', kind: 'shutdown' }]);
  assert.equal(log.find((e) => e.kind === 'restart-pending-fire')?.kind, 'restart-pending-fire');
});

test('a pending shutdown is set once, refuses a restart kind (card 2420), and fires once', (t) => {
  const { sw, fired } = harness(t);
  assert.equal(sw.set('lime', [], busyWork(), 'shutdown').ok, true);
  assert.deepEqual(sw.set('lime', [], busyWork(), 'shutdown'), { ok: true, already: true });
  const restart = sw.set('boss', [], busyWork(), 'restart');
  assert.equal(restart.ok, false, 'a restart no longer waits for idle');
  assert.equal(sw.state().kind, 'shutdown');
  sw.check(idleWork());
  sw.check(idleWork());
  assert.deepEqual(fired, [{ by: 'lime', kind: 'shutdown' }]);
});

test('a pending shutdown is not joined by a restart, and a repeat shutdown is a no-op', (t) => {
  const { sw } = harness(t);
  sw.set('lime', [], busyWork(), 'shutdown');
  assert.equal(sw.set('boss', [], busyWork(), 'restart').ok, false);
  const again = sw.set('boss', [], busyWork(), 'shutdown');
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
});

test('the published switch carries its kind, and an old switch file reads as a restart', (t) => {
  const { sw, root } = harness(t);
  sw.set('lime', [], busyWork(), 'shutdown');
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, RESTART_PENDING_FILE), 'utf8'));
  assert.equal(onDisk.kind, 'shutdown');
  const lines = restartPendingLines({ since: '2026-12-06T05:00:00.000Z', by: 'lime', inFlight: [], working: [] , kind: 'shutdown' });
  assert.match(lines[0], /SHUTDOWN PENDING/);
  assert.match(lines[0], /quits/);
  const legacy = restartPendingLines({ since: '2026-12-06T05:00:00.000Z', by: 'boss', inFlight: [], working: [] });
  assert.match(legacy[0], /RESTART PENDING/);
});

test('the status line says Camp is shutting down once the floor is idle', () => {
  assert.equal(restartPendingStatus({ working: [], firedAt: '2026-12-06T05:01:00.000Z', kind: 'shutdown' }), 'Floor idle: shutting down now.');
  assert.equal(restartPendingStatus({ working: [], firedAt: '2026-12-06T05:01:00.000Z' }), 'Floor idle: restarting now.');
});

test('restart_camp takes no shutdown action: the Boss has no shutdown path', () => {
  assert.equal(validateCampRestart('boss', 'boss', { when: 'idle' }).ok, false, 'card 2420: no idle restart');
  assert.equal(validateCampRestart('boss', 'boss', { action: 'shutdown' }).ok, true, 'unknown keys are dropped by the Boss path');
});

test('restartPendingBody validates the phone switch request', () => {
  assert.deepEqual(restartPendingBody({ on: true, kind: 'shutdown' }), { ok: true, on: true, kind: 'shutdown' });
  assert.deepEqual(restartPendingBody({ on: false }), { ok: true, on: false, kind: 'shutdown' });
  assert.equal(restartPendingBody({ on: 'yes' }).ok, false);
  assert.equal(restartPendingBody({ on: true, kind: 'exit' }).ok, false);
  assert.equal(restartPendingBody(null).ok, false);
});

test('Camp wires the shutdown for the desktop and phone switch: the idle fire quits without relaunch, and the wrap-up is the closing-time one', () => {
  const src = indexSource();
  const hookAt = src.indexOf('hive.setRestartCampHook(');
  const hook = src.slice(hookAt, src.indexOf('\n});', hookAt));
  assert.doesNotMatch(hook, /shutdown/, 'the Boss hook has no shutdown path');
  assert.match(src, /fire: \(by[^)]*\)[^\n]*shutdownCampNow\(by, \{\}, true[,)]/, 'idle fire of a shutdown calls shutdownCampNow');
  const shutdown = src.slice(src.indexOf('function shutdownCampNow('), src.indexOf('function setRestartPending('));
  assert.match(shutdown, /closingTime\.start\('shutdown'\)/, 'shutdown uses the same wrap-up');
  assert.doesNotMatch(shutdown, /startCampRestartWatchdog|CampRestartController|relaunch/i, 'shutdown never relaunches');
  assert.match(shutdown, /teardownAndQuit\('close'\)/, 'shutdown quits at the end of wrap-up');
  assert.match(shutdown, /appendLog\(\{ kind: 'camp-shutdown'/, 'shutdown is logged');
  assert.match(src, /hive:setRestartPending', \(_evt, on: unknown, kind: unknown\)/, 'the desktop IPC takes a kind');
  assert.match(src, /state && !state\.firedAt\) restartPendingTimer = setTimeout/, 'the idle check repeats until the shutdown fires');
});

test('the desktop button and phone control reach the same switch', () => {
  const pre = read('src/preload/index.ts');
  assert.match(pre, /setRestartPending: \(on: boolean, kind\?: 'shutdown'\)/);
  const banner = read('src/renderer/src/components/RestartPendingBanner.tsx');
  assert.match(banner, /ShutdownWhenIdleButton/, 'the desktop has a shut-down-when-idle button');
  assert.match(banner, /Cancel shutdown/);
  const phone = read('src/main/phone.ts');
  assert.match(phone, /POST' && url\.pathname === '\/api\/restart-pending'/);
  assert.match(phone, /restartPending\?: \(\) =>/);
  const page = read('src/main/phonePage.ts');
  assert.match(page, /Shut down when idle/);
});

test('the phone offers Restart when idle beside Shut down, each with its own confirm and kind', () => {
  const page = read('src/main/phonePage.ts');
  const node = page.slice(page.indexOf('function restartNode'), page.indexOf('function setRestart'));
  assert.match(node, /'Restart when idle'/);
  assert.match(node, /'Shut down when idle'/);
  assert.match(node, /setRestart\(true, 'restart'\)/);
  assert.match(node, /setRestart\(true, 'shutdown'\)/);
  assert.equal((node.match(/confirm\(/g) || []).length, 2, 'one confirm per button');
});
