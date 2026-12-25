'use strict';

/**
 * Card task-20261224124135-914: a planned shutdown waiting on a merge test holds the lanes and nothing else. Turns,
 * spawns and card starts are held once the test has ended (phase 'tools'). A window close keeps its 25 minute cap.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { rig, turns, until, GATE } = require('../test-support/camp-restart-request-914.cjs');

const pending = loadTs('src/main/restartPending.ts');
const { RestartPending, RESTART_PENDING_FILE, newTurnHeld, holdsDormantWake, spawnHeldByRestart, restartPendingRefusal, restartPendingLines, clearRestartPendingAtStart } = pending;
const shutdownGate = loadTs('src/main/shutdownGate.ts');
const closeDrain = loadTs('src/main/closeDrain.ts');
const status = loadTs('src/shared/restartPendingStatus.ts');

const CARD = { id: 'c1', status: 'todo', assignee: 'bulbasaur' };
const work = (over = {}) => ({ working: [{ agentId: 'bulbasaur', cards: [] }], inToolCall: [], maintenance: [], gates: [], ...over });
const idle = (over = {}) => work({ working: [], ...over });
const gated = { gates: ['w/a'], maintenance: ['A batch gate suite for w/a is running.'] };

function switchFor(t, fire = () => ({ ok: true })) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-phases-'));
  t.after(() => rmTree(root));
  const s = { released: 0, fired: 0 };
  const sw = new RestartPending({ root: () => root, fire: () => { s.fired++; return fire(); }, released: () => { s.released++; }, mailBoss: () => {}, log: () => {} });
  return { sw, s, root };
}

/** What a pending shutdown refuses: a new turn, a dormant wake, a spawn and a card start. */
const held = (state) => ({
  turn: newTurnHeld(state),
  wake: holdsDormantWake(state, { live: false, hasMail: true, cards: [] }),
  spawn: spawnHeldByRestart(state, { hasMail: true, cards: [] }) !== null,
  card: restartPendingRefusal(state, CARD.id, { status: 'doing' }, [CARD]) !== null
});
const NONE = { turn: false, wake: false, spawn: false, card: false };
const ALL = { turn: true, wake: true, spawn: true, card: true };

test('a planned shutdown leaves turns free during a running gate, then holds them', (t) => {
  const { sw } = switchFor(t);
  sw.set('lime', [CARD], work(gated), 'shutdown');
  assert.equal(sw.state().phase, 'gate');
  assert.deepEqual(held(sw.state()), NONE);
  sw.check(work());
  assert.equal(sw.state().phase, 'tools');
  assert.deepEqual(held(sw.state()), ALL);
});

test('a planned shutdown with no gate running holds turns at once', (t) => {
  const { sw } = switchFor(t);
  sw.set('lime', [CARD], work(), 'shutdown');
  assert.equal(sw.state().phase, 'tools');
  assert.deepEqual(held(sw.state()), ALL);
});

test('a planned shutdown never fires during the gate, and ends no parked session then', (t) => {
  const { sw, s } = switchFor(t);
  const parked = idle({ ...gated, parked: ['bulbasaur'] });
  sw.set('lime', [], parked, 'shutdown');
  assert.equal(s.fired, 0);
  assert.deepEqual(pending.parkedToEnd(sw.state(), parked), []);
  const after = work({ parked: ['bulbasaur'] });
  sw.check(after);
  assert.deepEqual(pending.parkedToEnd(sw.state(), after), ['bulbasaur']);
});

test('a planned shutdown that fails to fire releases its phase and hold; a busy one stays in the tool phase', (t) => {
  const busy = switchFor(t, () => ({ ok: false, error: 'a merge began', busy: true }));
  busy.sw.set('lime', [], idle(), 'shutdown');
  assert.equal(busy.sw.state().phase, 'tools');
  assert.equal(newTurnHeld(busy.sw.state()), true);
  assert.equal(busy.s.released, 0);
  const failed = switchFor(t, () => ({ ok: false, error: 'no' }));
  failed.sw.set('lime', [], idle(), 'shutdown');
  assert.equal(failed.sw.state(), null);
  assert.equal(failed.s.released, 1);
});

test('cancelling a planned shutdown in either phase releases what it held', (t) => {
  for (const at of [work(gated), work()]) {
    const { sw, s } = switchFor(t);
    sw.set('lime', [], at, 'shutdown');
    assert.equal(sw.cancel('lime'), true);
    assert.equal(s.released, 1);
    assert.deepEqual(held(sw.state()), NONE);
  }
});

test('a stored gate phase does not survive a Camp start', (t) => {
  const { sw, root } = switchFor(t);
  sw.set('lime', [], work(gated), 'shutdown');
  const file = path.join(root, RESTART_PENDING_FILE);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).phase, 'gate');
  clearRestartPendingAtStart(root);
  assert.equal(fs.existsSync(file), false);
});

test('shut down now during a running gate becomes the pending shutdown', () => {
  assert.equal(shutdownGate.shutdownNowRoute({ force: false, gates: ['w/a'] }), 'pending');
  assert.equal(shutdownGate.shutdownNowRoute({ force: false, gates: [] }), 'now');
});

test('a force shutdown skips the gate wait', async () => {
  assert.equal(shutdownGate.shutdownNowRoute({ force: true, gates: ['w/a'] }), 'now');
  let drains = 0;
  const gate = shutdownGate.createShutdownGate({ holdGateDrain: () => {}, releaseGateDrain: () => {} }, async () => { drains++; });
  assert.equal(await gate.drain(true, () => false), null);
  assert.equal(drains, 0);
});

test('the banner and the floor lines say work goes on until the tool phase', (t) => {
  for (const phase of ['gate', 'settle']) {
    assert.match(status.restartPhaseText(phase), /work goes on/i);
    assert.doesNotMatch(status.restartPhaseText(phase), /no new turns/i);
  }
  assert.match(status.restartPhaseText('gate'), /merge test/i);
  assert.match(status.restartPhaseText('tools'), /no new turns start/i);
  const { sw } = switchFor(t);
  sw.set('lime', [], work(gated), 'shutdown');
  assert.ok(restartPendingLines(sw.state()).join('\n').includes(status.restartPhaseText('gate')));
  sw.check(work());
  assert.ok(restartPendingLines(sw.state()).join('\n').includes(status.restartPhaseText('tools')));
});

// ---- Lime closes the window while a restart waits --------------------------

async function restartInGate() {
  const r = rig();
  r.s.gate = GATE;
  await r.restarts.request('chief', {});
  await until(() => r.s.holds === 1);
  return r;
}

test("wrapping up during a restart's gate phase closes Camp and never restarts it", async () => {
  const { s, restarts } = await restartInGate();
  const seen = [];
  const wrapUp = closeDrain.createWrapUpHandler({
    cancelRestart: () => restarts.cancel('lime', 'Lime is closing Camp'),
    start: () => { seen.push({ restart: restarts.current(), holds: s.holds }); return { ok: true }; }
  });
  await wrapUp();
  assert.deepEqual(seen, [{ restart: null, holds: 0 }], 'the restart is gone before the wrap-up starts');
  assert.equal(s.mails.length, 1, 'the Boss hears the restart was replaced');
  s.gate = null;
  await turns();
  assert.deepEqual(s.wraps, []);
  assert.equal(s.fires, 0);
});

test("killing Camp during a restart's gate phase quits at once and never relaunches", async () => {
  const { s, restarts } = await restartInGate();
  const quits = [];
  closeDrain.createConfirmCloseHandler({
    cancelCampShutdown: () => restarts.cancel('lime', 'Lime closed Camp'),
    closingTime: { cancel: () => {} },
    closeDrain: { kill: () => quits.push('close-now') }
  })();
  assert.deepEqual(quits, ['close-now']);
  s.gate = null;
  await turns();
  assert.equal(s.fires, 0);
  assert.deepEqual(s.wraps, []);
});

test('a window close still cuts the gate at its cap', async () => {
  const MIN = 60_000;
  assert.equal(closeDrain.CLOSE_GATE_CAP_MS, 25 * MIN);
  let now = 0;
  let cuts = 0;
  const verdict = await closeDrain.drainBatchGate(0, () => false, () => GATE, { now: () => now, sleep: async (ms) => { now += ms; }, onCap: () => { cuts++; } });
  assert.deepEqual({ ...verdict, now, cuts }, { ready: true, capped: true, now: 25 * MIN, cuts: 1 });
});

// ---- main's wiring (index.ts cannot be imported: Electron) ------------------

function body(start) {
  const src = indexSource();
  const i = src.indexOf(start);
  assert.ok(i >= 0, start + ' not found');
  return src.slice(i, src.indexOf('\n}\n', i));
}
const handler = (channel) => { const src = indexSource(); const i = src.indexOf("'" + channel + "'"); assert.ok(i >= 0, channel); return src.slice(i, src.indexOf('ipcMain.handle(', i)); };

test('wiring: every cancel and refusal in main goes through the request object', () => {
  assert.match(body('function restartCampNow('), /campRestarts\.request\(/);
  assert.match(body('function cancelCampShutdown('), /campRestarts\.cancel\(/);
  assert.match(body('function shutdownCampNow('), /shutdownRefusal\(/);
  assert.match(body('function setRestartPending('), /shutdownRefusal\(/);
  assert.match(handler('app:startClosingTime'), /createWrapUpHandler\(|wrapUpHandler\(/);
  assert.match(handler('hive:shutdownCampNow'), /shutdownNowRoute\(/);
  // The banner's Cancel and the Boss's cancel reach a restart that has not started its wrap-up.
  assert.match(handler('hive:setRestartPending'), /campRestarts\.cancel\(/);
  const src = indexSource();
  const hook = src.indexOf('setRestartCampHook(');
  assert.match(src.slice(hook, src.indexOf('\n  });', hook)), /campRestarts\.cancel\(/);
});

test('a live switch in its gate phase keeps its file', () => {
  assert.match(indexSource(), /hiveRoot && !restartPending\.state\(\) && clearRestartPendingAtStart\(hiveRoot\)/);
});

/** main's own setRestartPending and checkRestartPending, run on a stub floor whose timers fire by hand. */
function mainRequest(sw, floor) {
  const timers = [];
  const holds = new Set();
  const js = ts.transpileModule(['function setRestartPending(', 'function checkRestartPending('].map((f) => body(f) + '\n}').join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const scope = {
    shutdownRefusal: () => null, campRestarts: { current: () => null }, hive: { root: () => '/hive', gateDrainHolds: holds, tasks: () => ({}) },
    allowQuit: false, closingTime: { isActive: () => false }, tasksOf: () => [], shutdownGate: { hold: () => holds.add('shutdown') },
    restartPendingTimer: undefined, RESTART_PENDING_CHECK_MS: 1, RESTART_PENDING_RECHECK_MS: 1, restartPending: sw,
    currentFloorWork: floor, parkQuietSessions: () => {}, parkedToEnd: pending.parkedToEnd,
    setTimeout: (fn) => { timers.push(fn); return timers.length; }
  };
  const request = new Function('scope', 'with (scope) { ' + js + '; return setRestartPending; }')(scope);
  return { request, timers, holds };
}

test('a planned shutdown notices the gate ending with no hook event', (t) => {
  const { sw } = switchFor(t);
  let floor = work(gated);
  const { request, timers, holds } = mainRequest(sw, () => floor);
  // The request itself starts the check: no hook event or fleet beat calls it here.
  assert.deepEqual(request('lime', 'shutdown'), { ok: true });
  assert.deepEqual([...holds], ['shutdown']);
  assert.equal(timers.length, 1, 'the request started no check, so nothing sees the gate end');
  timers.shift()();
  assert.equal(sw.state().phase, 'gate');
  floor = work();
  while (sw.state().phase === 'gate') {
    assert.ok(timers.length, 'the check set no timer, so nothing sees the gate end');
    timers.shift()();
  }
  assert.equal(sw.state().phase, 'tools');
});

test('a planned shutdown refused as it is requested leaves no lane hold', (t) => {
  // On an idle floor the switch fires inside the request, so a refusal has already released the hold.
  const { sw, s } = switchFor(t, () => ({ ok: false, error: 'refused' }));
  const { request, timers, holds } = mainRequest(sw, () => idle());
  request('lime', 'shutdown');
  assert.equal(s.fired, 1);
  assert.equal(sw.state(), null);
  assert.deepEqual([...holds], [], 'a hold with no pending shutdown blocks every later gate');
  assert.equal(timers.length, 0);
});

test('wiring: only the close cuts a lane', () => {
  const src = indexSource();
  assert.deepEqual([...src.matchAll(/cutSuiteLanes\(hive, '(\w+)'\)/g)].map((m) => m[1]), ['close']);
});
