'use strict';

// Part 2 of 3 of batch-verdict-restart-857.test.cjs; the contract and shared fixture are in the first part and test-support/batch-verdict-restart-857-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { closeModule, quitModule, watchdogModule, tick, settle, until, floor, used, declineThenMoveMain, DRAIN_CAP_MS, DRAIN_GATE_CAP_MS, DRAIN_POLL_MS, drainVerdict, RestartResumer, heldFloor, controllerFixture, createCloseDrain, closeFixture, externalQuit } = require('../test-support/batch-verdict-restart-857-fixture.cjs');

test('a consumed batch verdict is not reloaded after a restart', async (t) => {
  const f = floor(t, { holdAfter: 'w/a' });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  assert.ok(await until(() => one.settled['w/a'], 15000), 'w/a settled');
  assert.equal(f.saved().verdicts.length, 2);
  const two = f.newHive({ unmerged: ['w/b'] });
  two.queue('w/b');
  assert.ok(await until(() => two.settled['w/b'], 15000), 'w/b settled after restart');
  assert.equal(used(two).length, 1, 'w/b took its cached verdict');
  assert.equal(f.saved().verdicts.length, 1, 'the consumed verdict was deleted from the file');
  const three = f.newHive();
  three.queue('w/b');
  assert.ok(await until(() => three.settled['w/b'], 15000), 'w/b settled after a second restart');
  assert.equal(used(three).length, 0, 'a consumed verdict is gone after another restart');
  // w/b's own green was saved when it took the verdict, so its replay reuses that green: check the reloaded map.
  three.loadBatchVerdicts();
  assert.equal(three.gtBatchVerdicts.size, 1, 'only the unconsumed verdict (w/c) is reloaded');
});

// Every gate after the restart takes longer than the old 2500ms settle() tick, so the parent test fails on this fixture and this one waits on events.
const SLOW_GATE_MS = 3000;

test('a declined tip is dropped when its own job takes a cached verdict (card 877)', async (t) => {
  const f = floor(t, { holdAfter: 'w/a', unmerged: ['w/a'], red: ['w-b.txt'] });
  const one = f.newHive();
  let slowOn = false; { const r0 = one.campSuiteRunner; one.campSuiteRunner = async (pl) => { if (slowOn) await new Promise((r) => setTimeout(r, SLOW_GATE_MS)); return r0(pl); }; const rg = one.releaseGateDrain.bind(one); one.releaseGateDrain = (x) => { slowOn = true; return rg(x); }; }
  for (const b of ['w/a', 'w/c', 'w/b']) one.queue(b);
  assert.ok(await until(() => one.settled['w/a']), 'w/a settled');
  assert.ok(f.saved().declined.includes(f.repo + '\0' + f.tip('w/b')), 'w/b declined by repo+tip');
  one.releaseGateDrain('restart');
  // Wait for w/b's own job (the event that drops the decline), not a race against the suite queue snapshot.
  assert.ok(await until(() => one.settled['w/b'], 15000), 'w/b own job finished');
  const key = f.repo + '\0' + f.tip('w/b');
  assert.ok(await until(() => !f.saved().declined.includes(key), 15000), 'w/b decline dropped from the saved state: ' + JSON.stringify(f.saved().declined));
});

test('a declined tip at the head of the queue is gated alone and its decline is dropped', async (t) => {
  const f = await declineThenMoveMain(t);
  const two = f.newHive();
  two.queue('w/b');
  two.queue('w/d');
  assert.ok(await until(() => two.settled['w/b'] && two.settled['w/d'], 15000), 'w/b and w/d settled');
  assert.ok(two.gates.length >= 1, 'w/b ran its own gate');
  assert.deepEqual(two.gates[0], ['later.txt', 'w-b.txt'], 'w/b ran alone: ' + JSON.stringify(two.gates));
  assert.equal(two.logs.filter((e) => e.kind === 'camp-batch-gate-declined-head-alone').length, 1);
  assert.ok(!f.saved().declined.some((k) => k.includes(f.tip('w/b'))), 'the decline was dropped once its own job judged it');
});

const NOW = Date.parse('2026-12-14T08:00:00.000Z');

function resumer(over = {}) {
  let now = NOW;
  const logs = [];
  const deps = {
    root: () => null, bossId: () => 'god', live: () => [], openCalls: () => [], unityAgents: () => [], batchGate: () => null,
    log: (e) => logs.push(e), now: () => now, sleep: async (ms) => { now += ms; }, ...over
  };
  return { r: new RestartResumer(deps), logs, nowOf: () => now };
}

test('restart drain waits for the in-flight batch gate', async () => {
  const gate = { since: NOW, branch: 'w/a' };
  const held = drainVerdict({ inToolCall: [], unityAgents: [], requestedAtMs: NOW, nowMs: NOW + DRAIN_CAP_MS, gate });
  assert.equal(held.ready, false, 'the 5 minute tool cap does not release a restart waiting on a gate');
  assert.equal(drainVerdict({ inToolCall: [], unityAgents: [], requestedAtMs: NOW, nowMs: NOW + 1000, gate: null }).ready, true);
  let polls = 0;
  const h = resumer({ batchGate: () => (++polls <= 3 ? gate : null) });
  const v = await h.r.drain(NOW);
  assert.equal(v.ready, true);
  const row = h.logs.find((e) => e.kind === 'restart-drain');
  assert.equal(row.gateWaitMs, 3 * DRAIN_POLL_MS);
  assert.equal(row.gateCapped, false);
});

test('restart drain stops waiting for the batch gate at its cap', async () => {
  assert.equal(DRAIN_GATE_CAP_MS, 25 * 60_000);
  const gate = { since: NOW, branch: 'w/a' };
  assert.equal(drainVerdict({ inToolCall: [], unityAgents: [], requestedAtMs: NOW, nowMs: NOW + DRAIN_GATE_CAP_MS - 1, gate }).ready, false);
  const h = resumer({ batchGate: () => gate });
  const v = await h.r.drain(NOW);
  assert.equal(v.ready, true);
  assert.equal(h.nowOf(), NOW + DRAIN_GATE_CAP_MS);
  const row = h.logs.find((e) => e.kind === 'restart-drain');
  assert.equal(row.gateCapped, true);
});

test('the gate drain hold stays set from drain ready until quit so no new gate starts', async (t) => {
  const { hive, finishG1, laneHeld } = heldFloor(t);
  let ready;
  // After drain ready, the quit waits until the lane has parked on the hold, so a broken hold starts w/b first.
  const drain = async () => { await new Promise((resolve) => { ready = resolve; }); await until(laneHeld); return { ready: true, capped: false, holding: [], cut: [] }; };
  const { controller, calls } = controllerFixture(t, hive, { drain });
  const done = controller.request({});
  assert.equal(await until(() => ready !== undefined), true, 'the drain started');
  await finishG1();
  ready();
  assert.equal((await done).ok, true);
  assert.equal(laneHeld(), true, 'the lane parked on the drain hold');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].holds, ['restart'], 'the hold was still set when teardownAndQuit ran');
  assert.deepEqual(calls[0].started, ['w/a'], 'no gate started for the queued card between drain ready and quit');
  assert.deepEqual([...hive.gateDrainHolds], ['restart'], 'it is never released on a successful quit');
});

test('the gate drain hold clears and the lane resumes when the restart is cancelled', async (t) => {
  const { hive, finishG1, laneHeld } = heldFloor(t);
  let cancelRestart;
  let cancelled = null;
  const drain = async (_ms, isCancelled) => { cancelled = isCancelled; await until(isCancelled, 5000); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; };
  const { controller, calls } = controllerFixture(t, hive, {
    drain,
    beginShutdown: (complete, cancel) => { cancelRestart = cancel; complete(); return { ok: true }; }
  });
  assert.equal((await controller.request({})).ok, true);
  assert.equal(await until(() => cancelled !== null), true, 'the drain started');
  await finishG1();
  assert.equal(await until(laneHeld), true, 'the lane parked on the drain hold');
  assert.deepEqual(hive.started, ['w/a'], 'held while the drain runs');
  cancelRestart();
  assert.equal(await until(() => hive.started.includes('w/b')), true, 'the lane resumed after the cancel');
  assert.equal(cancelled(), true);
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b'], 'the lane started the queued card once the restart was cancelled');
  assert.deepEqual(calls, []);
});

test('the gate drain hold clears and the lane resumes when the quit fails', async (t) => {
  const { hive, finishG1 } = heldFloor(t);
  let ready;
  const drain = async () => { await new Promise((resolve) => { ready = resolve; }); return { ready: true, capped: false, holding: [], cut: [] }; };
  const { controller, quittingCalls } = controllerFixture(t, hive, { drain, teardownAndQuit: () => { throw new Error('quit failed'); } });
  const done = controller.request({});
  assert.equal(await until(() => ready !== undefined), true, 'the drain started');
  await finishG1();
  ready();
  const result = await done;
  assert.equal(result.ok, false);
  await until(() => [...hive.gateDrainHolds].length === 0 && !hive.quitting && hive.started.length >= 2, 5000);
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.equal(hive.quitting, false, 'the quitting flag the restart set is cleared again: ' + JSON.stringify(quittingCalls));
  assert.deepEqual(hive.started, ['w/a', 'w/b']);
});

test('a second close quits now even during a restart drain', async (t) => {
  // A second confirm while the close drain waits.
  const first = heldFloor(t);
  await first.started();
  const a = closeFixture(t, first.hive, { drain: async (_ms, isCancelled) => { await until(isCancelled, 5000); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; } });
  const waiting = a.close.confirm();
  await tick();
  assert.equal(a.quits.length, 0);
  await a.close.confirm();
  assert.deepEqual(a.quits.map((q) => q.via), ['close-now']);
  a.close.dismiss();
  await waiting;
  // A confirm while a restart drain holds the lane.
  const second = heldFloor(t);
  await second.started();
  second.hive.holdGateDrain('restart');
  const b = closeFixture(t, second.hive, { drain: async () => { throw new Error('a restart drain is running: do not start another'); } });
  await b.close.confirm();
  assert.deepEqual(b.quits.map((q) => q.via), ['close-now']);
  assert.deepEqual(b.quits[0].holds, ['restart'], "the restart's hold is left alone: the process exits");
});

// ── camp-quit log ────────────────────────────────────────────────────────────────────────────────────────────────

test('every quit path logs camp-quit with its via', () => {
  const { QUIT_VIAS, createCampQuit } = quitModule;
  assert.deepEqual([...QUIT_VIAS].sort(), ['close', 'close-now', 'external-restart', 'restart', 'signal', 'window-all-closed']);
  const events = [];
  const order = [];
  const quit = createCampQuit({ log: (e) => { events.push(e); order.push('log'); }, teardown: () => order.push('teardown') });
  for (const via of QUIT_VIAS) quit(via);
  assert.deepEqual(events.map((e) => [e.kind, e.via]), [...QUIT_VIAS].map((via) => ['camp-quit', via]));
  assert.deepEqual(order.slice(0, 2), ['log', 'teardown'], 'the line is written before the teardown starts');
  // Every call site of the real teardownAndQuit names its via.
  const dir = path.join(__dirname, '..', 'src', 'main');
  const seen = new Set();
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const lines = fs.readFileSync(path.join(dir, name), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/function teardownAndQuit|^import /.test(line)) return;
      for (const m of line.matchAll(/teardownAndQuit\(([^)]*)\)/g)) {
        const via = m[1].replace(/['"]/g, '');
        assert.ok(QUIT_VIAS.includes(via), name + ':' + (i + 1) + ' calls teardownAndQuit(' + m[1] + ') without a known via');
        seen.add(via);
      }
    });
  }
  for (const via of ['window-all-closed', 'signal', 'external-restart', 'restart']) assert.ok(seen.has(via), 'a call site passes via ' + via);
});

test('a failed campQuit in the real external restart quit releases the lane and clears allowQuit, externalRestartQuitting and hive.quitting', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  const { quitFor, flags, logs, errors } = externalQuit(hive);
  const done = quitFor({ token: 'tok' });
  assert.equal(await until(() => hive.gateDrainHolds.has('external')), true, 'the external drain holds the lane');
  assert.deepEqual([...hive.gateDrainHolds], ['external']);
  assert.equal(flags.allowQuit, true);
  assert.equal(flags.externalRestartQuitting, true);
  await finishG1();
  await done; // resolves: the parkAndQuit failure is caught
  assert.deepEqual(errors, ['Error: teardown failed']);
  assert.equal(hive.quitting, false, 'hive.quitting is reset on a live Camp');
  assert.equal(flags.allowQuit, false);
  assert.equal(flags.externalRestartQuitting, false);
  assert.ok(logs.some((row) => row.kind === 'camp-quit' && row.via === 'external-restart'));
  assert.ok(logs.some((row) => row.kind === 'external-restart-quit-failed' && row.token === 'tok'));
  assert.equal(await until(() => hive.started.includes('w/b'), 5000), true, 'the lane started the queued card');
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b'], 'the lane runs the queued card');
});

test('a failed external restart quit disarms the quit watchdog, so a live Camp is never force-exited and a later quit re-arms it', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  const { quitFor, errors, exits, timers, watchdog } = externalQuit(hive);
  const done = quitFor({ token: 'tok' });
  assert.equal(await until(() => hive.gateDrainHolds.has('external')), true, 'the external drain holds the lane');
  await finishG1();
  await done;
  assert.deepEqual(errors, ['Error: teardown failed']);
  assert.equal(timers.size, 0, 'the hard-exit timer is cleared');
  assert.deepEqual(exits, []);
  assert.equal(watchdog.arm(), true, 'a later real quit arms the watchdog again');
  assert.equal(timers.size, 1);
  for (const timer of timers) timer.fn();
  assert.deepEqual(exits, [0]);
});

test('a failed external restart quit leaves a watchdog armed by an earlier failed quit, so that quit still force-exits', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  const { quitFor, teardownAndQuit, errors, exits, timers, watchdog } = externalQuit(hive);
  const done = quitFor({ token: 'tok' });
  assert.equal(await until(() => hive.gateDrainHolds.has('external')), true, 'the external drain holds the lane');
  assert.throws(() => teardownAndQuit('close-now'), /teardown failed/); // a close during the external drain
  assert.equal(watchdog.armed(), true);
  await finishG1();
  await done;
  assert.deepEqual(errors, ['Error: teardown failed']);
  assert.equal(timers.size, 1, 'the close quit keeps its hard-exit timer');
  for (const timer of timers) timer.fn();
  assert.deepEqual(exits, [0]);
});

test('teardownAndQuit keeps the watchdog armed when the quit succeeds', () => {
  const timers = new Set();
  const watchdog = watchdogModule.createQuitWatchdog({ exit: () => {}, setTimer: (fn, ms) => { const tm = { fn, ms }; timers.add(tm); return tm; }, clearTimer: (tm) => timers.delete(tm) });
  let quitting = false;
  const vias = [];
  watchdogModule.createTeardownAndQuit({ setQuitting: (q) => { quitting = q; }, watchdog, quit: (via) => vias.push(via) })('close');
  assert.equal(quitting, true);
  assert.deepEqual(vias, ['close']);
  assert.equal(timers.size, 1);
});

test('snip-155953: kill quits at once with close-now and never waits on the gate drain', async () => {
  const quits = [];
  let drained = false;
  const holds = new Set();
  const hive = { gateDrainHolds: holds, holdGateDrain: (o) => holds.add(o), releaseGateDrain: (o) => holds.delete(o) };
  const cd = closeModule.createCloseDrain({ hive, drain: () => { drained = true; return new Promise(() => {}); }, quit: (v) => quits.push(v), setQuitting: () => {} });
  cd.kill();
  assert.deepEqual(quits, ['close-now']);
  assert.equal(drained, false);
  const cd2 = closeModule.createCloseDrain({ hive, drain: () => new Promise(() => {}), quit: (v) => quits.push(v), setQuitting: () => {} });
  void cd2.confirm();
  cd2.kill();
  assert.deepEqual(quits, ['close-now', 'close-now']);
});

test('app:confirmClose handler: kill with live sessions quits at once, no wrap-up mail, wrap-up still waits', async () => {
  const quits = []; const calls = []; let drained = false;
  const holds = new Set();
  const hive = { gateDrainHolds: holds, holdGateDrain: (o) => holds.add(o), releaseGateDrain: (o) => holds.delete(o) };
  const closeDrain = closeModule.createCloseDrain({ hive, drain: () => { drained = true; return new Promise(() => {}); }, quit: (v) => quits.push(v), setQuitting: () => {} });
  const closingTime = { start: () => calls.push('wrapup-mail'), cancel: () => calls.push('cancel') };
  const handler = closeModule.createConfirmCloseHandler({ cancelCampShutdown: () => calls.push('cancelShutdown'), closingTime, closeDrain });
  // wrap-up's conclusion path waits on the gate: no quit yet
  void closeDrain.confirm();
  assert.deepEqual(quits, []);
  handler(); // kill with the gate still in flight
  assert.deepEqual(quits, ['close-now']);
  assert.deepEqual(calls, ['cancelShutdown', 'cancel']);
  assert.ok(!calls.includes('wrapup-mail'));
  // a lone wrap-up conclusion does not quit until the gate drains
  const q2 = [];
  const cd2 = closeModule.createCloseDrain({ hive, drain: () => new Promise(() => {}), quit: (v) => q2.push(v), setQuitting: () => {} });
  void cd2.confirm();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(q2, []);
});
