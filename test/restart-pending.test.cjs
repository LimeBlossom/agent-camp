'use strict';

/**
 * Restart pending: one switch that holds new work while the cards already in flight
 * run to their next stop, then restarts Camp once when the floor is idle. The hold
 * lives in the switch, never in card statuses.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const {
  RESTART_PENDING_FILE,
  RestartPending,
  ToolCallTracker,
  floorWork,
  floorIdle,
  restartPendingRefusal,
  holdsDormantWake,
  restartPendingLines,
  readRestartPending,
  clearRestartPendingAtStart
} = loadTs('src/main/restartPending.ts');
const { TodoNudger, openCards } = loadTs('src/main/todoNudge.ts');
const { CAMP_MCP_TOOLS, floorSummary } = loadTs('src/main/campTools.ts');
const { validateCampRestart } = loadTs('src/main/campRestart.ts');

const card = (id, status = 'todo', assignee = 'bulba', extra = {}) => ({ id, title: `Title ${id}`, assignee, status, dependsOn: [], ...extra });
const idleWork = () => ({ working: [], inToolCall: [], maintenance: [] });
const busyWork = () => ({ working: [{ agentId: 'bulba', cards: ['a'] }], inToolCall: [], maintenance: [] });

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-pending-'));
  t.after(() => rmTree(root));
  return root;
}

function switchHarness(t, { fire = () => ({ ok: true }) } = {}) {
  const root = tmpRoot(t);
  const fired = [];
  const released = [];
  const mail = [];
  const log = [];
  const sw = new RestartPending({
    root: () => root,
    fire: (by, kind, work) => { fired.push(by); return fire(by, kind, work); },
    released: () => released.push(true),
    mailBoss: (subject, body) => mail.push({ subject, body }),
    log: (event) => log.push(event),
    now: () => new Date('2026-11-30T05:00:00.000Z')
  });
  return { root, sw, fired, released, mail, log };
}

// ---- the switch ---------------------------------------------------------

test('setting the switch publishes it in restart-pending.json with the floor snapshot', (t) => {
  const h = switchHarness(t);
  const res = h.sw.set('chief', [card('a', 'doing'), card('b')], busyWork(), 'shutdown');
  assert.deepEqual(res, { ok: true, already: false });
  assert.equal(h.sw.isOn(), true);
  const onDisk = readRestartPending(h.root);
  assert.equal(onDisk.by, 'chief');
  assert.equal(onDisk.since, '2026-11-30T05:00:00.000Z');
  assert.deepEqual(onDisk.working, [{ agentId: 'bulba', cards: ['a'] }]);
  assert.ok(fs.existsSync(path.join(h.root, RESTART_PENDING_FILE)));
  assert.deepEqual(h.fired, [], 'a busy floor does not restart');
});

test('setting it twice keeps the first one', (t) => {
  const h = switchHarness(t);
  h.sw.set('chief', [], busyWork(), 'shutdown');
  assert.deepEqual(h.sw.set('lime', [], busyWork(), 'shutdown'), { ok: true, already: true });
  assert.equal(readRestartPending(h.root).by, 'chief');
});

test('the idle check fires the restart once, and only when the floor is idle', (t) => {
  const h = switchHarness(t);
  h.sw.set('chief', [card('a', 'doing')], busyWork(), 'shutdown');
  assert.equal(h.sw.check(busyWork()), false);
  assert.equal(h.sw.check({ working: [], inToolCall: ['chief'], maintenance: [] }), false, 'no restart while an agent is mid-tool-call');
  assert.equal(h.sw.check({ working: [], inToolCall: [], maintenance: ['A merge is in progress.'] }), false, 'no restart during a merge or autobuild');
  assert.deepEqual(h.fired, []);
  assert.equal(h.sw.check(idleWork()), true);
  assert.equal(h.sw.check(idleWork()), false);
  assert.equal(h.sw.check(idleWork()), false);
  assert.deepEqual(h.fired, ['chief'], 'one restart, whatever the number of idle checks');
  assert.ok(readRestartPending(h.root).firedAt, 'the floor view shows the restart is under way');
});

test('setting the switch on an already idle floor restarts at once', (t) => {
  const h = switchHarness(t);
  h.sw.set('chief', [], idleWork(), 'shutdown');
  assert.deepEqual(h.fired, ['chief']);
});

test('a check while the switch is off never restarts', (t) => {
  const h = switchHarness(t);
  assert.equal(h.sw.check(idleWork()), false);
  assert.deepEqual(h.fired, []);
});

test('a refused restart clears the switch, releases the work and tells the Boss', async (t) => {
  const h = switchHarness(t, { fire: () => Promise.resolve({ ok: false, error: 'Cannot relaunch a dev build.' }) });
  h.sw.set('chief', [], busyWork(), 'shutdown');
  h.sw.check(idleWork());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.sw.isOn(), false);
  assert.equal(readRestartPending(h.root), null);
  assert.equal(h.released.length, 1);
  assert.equal(h.mail.length, 1);
  assert.match(h.mail[0].body, /Cannot relaunch a dev build/);
});

test('a busy refusal keeps the switch on, logs why, and fires again on the next idle check', (t) => {
  let calls = 0;
  const h = switchHarness(t, { fire: () => (++calls === 1 ? { ok: false, error: 'god is mid-step.', busy: true } : { ok: true }) });
  h.sw.set('lime', [], busyWork(), 'shutdown');
  assert.equal(h.sw.check(idleWork()), true);
  assert.equal(h.sw.isOn(), true);
  assert.equal(h.sw.state().firedAt, undefined);
  assert.equal(h.released.length, 0);
  assert.equal(h.mail.length, 0);
  assert.equal(h.sw.check(idleWork()), true);
  assert.deepEqual(h.fired, ['lime', 'lime']);
});

test('the fire is handed the floor snapshot the idle check used', (t) => {
  let seen;
  const h = switchHarness(t, { fire: (_by, _kind, work) => { seen = work; return { ok: true }; } });
  h.sw.set('lime', [], busyWork(), 'shutdown');
  const work = { ...idleWork(), parked: ['tepig'] };
  h.sw.check(work);
  assert.deepEqual(seen.parked, ['tepig']);
});

test('cancelling clears the switch and releases everything', (t) => {
  const h = switchHarness(t);
  h.sw.set('chief', [], busyWork(), 'shutdown');
  assert.equal(h.sw.cancel('lime'), true);
  assert.equal(h.sw.isOn(), false);
  assert.equal(readRestartPending(h.root), null);
  assert.equal(h.released.length, 1);
  assert.equal(h.sw.check(idleWork()), false, 'a cancelled switch never restarts');
  assert.deepEqual(h.fired, []);
  assert.equal(h.sw.cancel('lime'), false, 'cancelling an unset switch is a no-op');
  assert.equal(h.released.length, 1);
});

test('the switch never rewrites a card status', (t) => {
  const h = switchHarness(t);
  const ledger = [card('a', 'doing'), card('b'), card('c', 'blocked')];
  const before = JSON.stringify(ledger);
  h.sw.set('chief', ledger, busyWork(), 'shutdown');
  h.sw.check(busyWork());
  h.sw.cancel('chief');
  assert.equal(JSON.stringify(ledger), before);
});

test('the next app start clears a switch left on disk', (t) => {
  const h = switchHarness(t);
  h.sw.set('chief', [], busyWork(), 'shutdown');
  assert.equal(clearRestartPendingAtStart(h.root), true);
  assert.equal(readRestartPending(h.root), null);
  assert.equal(clearRestartPendingAtStart(h.root), false);
});

// ---- what counts as working ---------------------------------------------

test('floorWork: a live worker mid-turn is work; idle, a doing card on a sleeper and the Boss are not (card 2239)', () => {
  const work = floorWork({
    live: [
      { agentId: 'busy', idle: false },
      { agentId: 'idle', idle: true },
      { agentId: 'chief', idle: false }
    ],
    bossId: 'chief',
    tasks: [card('d1', 'doing', 'sleeper'), card('b1', 'blocked', 'idle'), card('t1', 'todo', 'idle'), card('x', 'doing', 'gone')],
    agents: { busy: {}, idle: {}, chief: {}, sleeper: {}, gone: { archived: true } },
    inToolCall: [],
    maintenance: []
  });
  assert.deepEqual(work.working.map((w) => w.agentId), ['busy']);
  assert.equal(floorIdle(work), false);
});

test('floorWork: an open Lime ask or an answered one holds nothing; live mid-turn activity does', () => {
  const asked = (id, who) => card(id, 'doing', who, { humanQA: [{ q: 'ok?' }] });
  const base = { bossId: 'chief', agents: { a: {}, b: {}, chief: {} }, inToolCall: [], maintenance: [] };
  const idle = floorWork({ ...base, live: [{ agentId: 'a', idle: true }], tasks: [asked('d1', 'a')] });
  assert.equal(floorIdle(idle), true);
  const answered = floorWork({ ...base, live: [{ agentId: 'a', idle: true }], tasks: [card('d1', 'doing', 'a', { humanQA: [{ q: 'ok?', a: 'yes' }] })] });
  assert.equal(floorIdle(answered), true, 'a doing card holds nothing');
  const mid = floorWork({ ...base, live: [{ agentId: 'a', idle: false, quietMs: 0 }], tasks: [asked('d1', 'a')] });
  assert.deepEqual(mid.working.map((w) => [w.agentId, w.why]), [['a', 'mid-turn']]);
});

test('floorIdle needs no worker, no tool call and no maintenance', () => {
  assert.equal(floorIdle(idleWork()), true);
  assert.equal(floorIdle({ working: [], inToolCall: ['chief'], maintenance: [] }), false);
  assert.equal(floorIdle({ working: [], inToolCall: [], maintenance: ['An autobuild is in progress.'] }), false);
});

test('ToolCallTracker: in a call from PreToolUse to PostToolUse; Stop ends any call', () => {
  const calls = new ToolCallTracker();
  calls.note('chief', 'PreToolUse');
  calls.note('chief', 'PreToolUse');
  assert.deepEqual(calls.active(), ['chief']);
  calls.note('chief', 'PostToolUse');
  assert.deepEqual(calls.active(), ['chief'], 'a parallel call is still running');
  calls.note('chief', 'PostToolUseFailure');
  assert.deepEqual(calls.active(), []);
  calls.note('bulba', 'PreToolUse');
  calls.note('bulba', 'Stop');
  assert.deepEqual(calls.active(), [], 'a denied call has no PostToolUse; the Stop ends it');
  calls.note('bulba', 'PreToolUse');
  calls.forget('bulba');
  assert.deepEqual(calls.active(), []);
});

// ---- the scheduler gate -------------------------------------------------

test('a worker may not start any card while the switch is on', (t) => {
  const h = switchHarness(t);
  const ledger = [card('a', 'doing'), card('b'), card('c', 'blocked')];
  assert.equal(restartPendingRefusal(null, 'b', { status: 'doing' }, ledger), null, 'no switch, no refusal');
  h.sw.set('chief', ledger, busyWork(), 'shutdown');
  const state = h.sw.state();
  assert.match(restartPendingRefusal(state, 'b', { status: 'doing' }, ledger), /shutdown/i);
  ledger.push(card('n'));
  assert.match(restartPendingRefusal(state, 'n', { status: 'doing' }, ledger) ?? '', /shutdown/i, 'a card made after the switch waits too');
  assert.equal(restartPendingRefusal(state, 'a', { status: 'doing' }, ledger), null, 'a doing card runs on');
  assert.equal(restartPendingRefusal(state, 'b', { status: 'blocked', notesAppend: 'x' }, ledger), null, 'only a start is refused');
  assert.match(restartPendingRefusal(state, 'c', { status: 'doing' }, ledger) ?? '', /shutdown/i, 'a blocked card waits too (card 2239)');
  ledger[2] = card('c', 'todo', 'bulba', { sendBacks: 1 });
  assert.match(restartPendingRefusal(state, 'c', { status: 'doing' }, ledger) ?? '', /shutdown/i, 'so does a rework');
});

test('a start is refused from every status but doing (card 2294)', (t) => {
  const h = switchHarness(t);
  const statuses = ['todo', 'blocked', 'rework', 'review', 'done'];
  const ledger = [card('a', 'doing'), ...statuses.map((s) => card('s-' + s, s))];
  h.sw.set('chief', ledger, busyWork(), 'shutdown');
  const state = h.sw.state();
  for (const s of statuses) {
    assert.match(restartPendingRefusal(state, 's-' + s, { status: 'doing' }, ledger) ?? '', /shutdown/i, s + ' waits (a reopen from review or done is a start too)');
    assert.equal(restartPendingRefusal(state, 's-' + s, { status: s }, ledger), null, s + ': only a start to doing is refused');
  }
  assert.equal(restartPendingRefusal(state, 'a', { status: 'doing' }, ledger), null, 'doing runs on');
  assert.equal(restartPendingRefusal(state, 'ghost', { status: 'doing' }, ledger), null, 'an unknown card is not ours to refuse');
});

test('a dormant worker wakes for nothing while pending: mail and doing cards queue (card 2239)', (t) => {
  const h = switchHarness(t);
  assert.equal(holdsDormantWake(null, { live: false, hasMail: false, cards: [card('b')] }), false);
  h.sw.set('chief', [], busyWork(), 'shutdown');
  const state = h.sw.state();
  assert.equal(holdsDormantWake(state, { live: false, hasMail: false, cards: [card('b')] }), true);
  assert.equal(holdsDormantWake(state, { live: false, hasMail: true, cards: [card('b')] }), true, 'mail queues');
  assert.equal(holdsDormantWake(state, { live: false, hasMail: false, cards: [card('a', 'doing')] }), true, 'a doing card resumes after the restart');
  assert.equal(holdsDormantWake(state, { live: true, hasMail: false, cards: [card('b')] }), false, 'live sessions are the nudger\'s to hold');
});

function nudgeHarness({ ledger, held = true } = {}) {
  let seq = 0;
  const pending = new Map();
  const scheduler = { set: (fn) => { const id = ++seq; pending.set(id, fn); return id; }, clear: (id) => { pending.delete(id); } };
  const flush = () => { for (const [id, fn] of [...pending]) { pending.delete(id); fn(); } };
  const state = { ledger, held, hasMail: false };
  const nudges = [];
  const closes = [];
  const nudger = new TodoNudger({
    facts: (id) => ({ eligible: true, hasMail: state.hasMail, canClose: true, cards: openCards(id, state.ledger), finishedCards: [], memoryUpdated: false }),
    nudge: (id, cards) => { nudges.push(cards.map((c) => c.id)); return true; },
    ignored: () => {},
    close: (id, cards) => { closes.push(cards.map((c) => c.id)); return true; },
    newWorkHeld: () => state.held,
    scheduler
  });
  const stop = () => { nudger.noteHook('bulba', 'Stop'); flush(); };
  return { state, nudges, closes, nudger, stop, flush };
}

test('the scheduler starts no new card while the switch is on, and starts it once released', () => {
  const h = nudgeHarness({ ledger: [] });
  h.nudger.begin('bulba', []);
  h.stop();
  h.state.ledger = [card('c')];
  h.nudger.cardsChanged();
  h.flush();
  assert.deepEqual(h.closes, [], 'no fresh session for a new card');
  assert.deepEqual(h.nudges, [], 'and no nudge to start it in this one');
  h.state.held = false;
  h.nudger.cardsChanged();
  assert.deepEqual(h.closes, [['c']], 'the queued card starts normally after the release');
});

test('a Stop with only todo cards left neither closes nor nudges while held', () => {
  const h = nudgeHarness({ ledger: [card('a'), card('b')] });
  h.nudger.begin('bulba', ['a', 'b']);
  h.state.ledger = [card('a', 'blocked'), card('b')];
  h.stop();
  assert.deepEqual(h.closes, []);
  assert.deepEqual(h.nudges, []);
});

test('a doing card is not nudged while held (card 2239)', () => {
  const h = nudgeHarness({ ledger: [card('d', 'doing'), card('b')] });
  h.nudger.begin('bulba', ['d', 'b'], ['d']);
  h.stop();
  assert.deepEqual(h.closes, []);
  assert.deepEqual(h.nudges, []);
});

test('mail for an idle worker with a new card is typed in while held, not held back for a close', () => {
  const h = nudgeHarness({ ledger: [] });
  h.nudger.begin('bulba', []);
  h.stop();
  h.state.ledger = [card('c')];
  h.state.hasMail = true;
  assert.equal(h.nudger.holdMail('bulba'), false);
  assert.deepEqual(h.closes, []);
});

// ---- the Boss tool and the floor view -----------------------------------

test('restart_camp takes when:"now" and cancel, and refuses "idle"', () => {
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'restart_camp');
  assert.deepEqual(tool.inputSchema.properties.when.enum, ['now']);
  assert.equal(tool.inputSchema.properties.cancel.type, 'boolean');
  assert.equal(validateCampRestart('chief', 'chief', { when: 'idle' }).ok, false, 'the idle restart is retired');
  assert.deepEqual(validateCampRestart('chief', 'chief', { cancel: true }), { ok: true, request: { cancel: true } });
  assert.deepEqual(validateCampRestart('chief', 'chief', { when: 'now', force: true }), { ok: true, request: { when: 'now', force: true } });
  assert.equal(validateCampRestart('chief', 'chief', { when: 'later' }).ok, false);
  assert.equal(validateCampRestart('chief', 'chief', { cancel: true, when: 'idle' }).ok, false);
  assert.equal(validateCampRestart('worker', 'chief', { when: 'idle' }).ok, false);
});

test('the floor tool leads with the shutdown pending banner', (t) => {
  const h = switchHarness(t);
  fs.writeFileSync(path.join(h.root, 'tasks.json'), JSON.stringify({ tasks: [card('a', 'doing')] }));
  assert.doesNotMatch(floorSummary({ hiveRoot: h.root }).summary, /SHUTDOWN PENDING/);
  h.sw.set('chief', [card('a', 'doing')], { working: [{ agentId: 'bulba', cards: ['a'] }, { agentId: 'squirt', cards: [] }], inToolCall: [], maintenance: [] }, 'shutdown');
  const summary = floorSummary({ hiveRoot: h.root }).summary;
  assert.match(summary.split('\n')[0], /^SHUTDOWN PENDING/);
  assert.match(summary, /2 agents still working/);
  assert.match(summary, /bulba \(a\)/);
  assert.match(summary, /squirt/);
});

test('restartPendingLines says when the shutdown is under way', (t) => {
  const h = switchHarness(t);
  assert.deepEqual(restartPendingLines(null), []);
  h.sw.set('chief', [], idleWork(), 'shutdown');
  assert.match(restartPendingLines(h.sw.state()).join('\n'), /shutting down now/i);
});

// ---- main and renderer wiring -------------------------------------------

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const body = (src, start, end = '\n});') => {
  const at = src.indexOf(start);
  assert.ok(at >= 0, `missing ${start}`);
  return src.slice(at, src.indexOf(end, at));
};

test('main gates every start of new work on the switch', () => {
  const src = indexSource();
  assert.match(body(src, 'todoNudger = new TodoNudger({', '\n});'), /newWorkHeld: \(\) => turnsHeld\(\)/);
  assert.match(body(src, 'function wakeModeFor(', '\n}'), /holdsDormantWake\(/);
  assert.match(body(src, "ipcMain.handle('hive:takeWakeRequests'"), /turnsHeld\(\)/);
  assert.match(body(src, 'async function ephemeralWorkerTick(', '\n}\n'), /turnsHeld\(\)/);
  assert.match(body(src, 'hive.setCardPatchGate('), /restartPendingRefusal\(/);
  assert.match(body(src, "ipcMain.handle('hive:cardClose',"), /holdsDormantWake\(/);
});

test('main cancels the shutdown switch through the restart hook, fires it, and clears it at start', () => {
  const src = indexSource();
  const hook = body(src, 'hive.setRestartCampHook(');
  assert.doesNotMatch(hook, /request\.when === 'idle'/, 'the idle restart is retired');
  assert.match(hook, /request\.cancel/);
  assert.match(src, /clearRestartPendingAtStart\(/);
  assert.match(src, /toolCalls\.note\(/);
  assert.match(src, /restartPending\.check\(/);
});

test('the floor view shows the banner and lets Lime set or cancel the switch', () => {
  const preload = read('src/preload/index.ts');
  assert.match(preload, /onRestartPending:/);
  assert.match(preload, /setRestartPending:/);
  const app = read('src/renderer/src/App.tsx');
  assert.match(app, /<RestartPendingBanner/);
});
