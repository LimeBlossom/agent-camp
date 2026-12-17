'use strict';

/**
 * Card 2239: restart_camp when:idle fires at the first turn boundary, not when every doing card ends.
 *
 * DESIGN (which work survives a Camp restart):
 *  - A doing card is durable: it lives in tasks.json, its handoff brief and branch are on disk, and
 *    cards already start in a fresh session. So a doing card holds nothing; the restart resumes it.
 *  - A session mid-turn holds the restart: its in-flight turn would be lost. That includes a long
 *    child job (a retrain, a Unity run) running under an open tool call: the job dies with Camp.
 *  - Camp-owned maintenance (suite, merge, autobuild, spawn) holds it.
 *  - While the switch is on Camp starts no new turn: no wake (mail or doing card), no nudge, no card
 *    start by a live session (todo, blocked or rework alike). All of it queues and runs after the restart.
 *
 * State/path table (one test per row):
 *  pending + agent mid-turn            -> waits
 *  pending + open tool call (long job) -> waits
 *  pending + all at a turn boundary    -> fires, doing cards or not
 *  pending + dormant doing holder      -> fires (no stuck-holder hold)
 *  pending + suite/merge running       -> waits
 *  pending + wake / spawn / rework     -> held, mail or doing card included
 *  pending + nudge                     -> none, doing card included
 *  pending + live session starts card -> refused for todo, blocked and rework
 *  after the restart                   -> doing cards and queued mail start normally
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { RestartPending, floorWork, floorIdle, holdsDormantWake, spawnHeldByRestart, restartPendingRefusal, restartPendingLines } = loadTs('src/main/restartPending.ts');
const { TodoNudger, openCards } = loadTs('src/main/todoNudge.ts');

const card = (id, status = 'todo', assignee = 'bulba', extra = {}) => ({ id, title: `Title ${id}`, assignee, status, dependsOn: [], ...extra });
const base = { bossId: 'chief', agents: { a: {}, b: {}, chief: {} }, inToolCall: [], maintenance: [] };

function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-boundary-'));
  t.after(() => rmTree(root));
  const fired = [];
  const sw = new RestartPending({
    root: () => root, fire: (by) => { fired.push(by); return { ok: true }; }, released: () => {}, mailBoss: () => {}, log: () => {},
    now: () => new Date('2026-12-07T16:00:00Z'), timer: () => () => {}
  });
  return { sw, fired };
}

test('pending + agent mid-turn waits, doing card or not', (t) => {
  const h = harness(t);
  const work = floorWork({ ...base, live: [{ agentId: 'a', idle: false, quietMs: 0 }], tasks: [card('d1', 'doing', 'a')] });
  assert.deepEqual(work.working.map((w) => [w.agentId, w.why]), [['a', 'mid-turn']]);
  h.sw.set('chief', [card('d1', 'doing', 'a')], work, 'shutdown');
  assert.deepEqual(h.fired, []);
});

test('pending + an open tool call (a long child job) waits', (t) => {
  const h = harness(t);
  const work = floorWork({ ...base, live: [{ agentId: 'a', idle: false, quietMs: 10 * 60_000 }], tasks: [card('d1', 'doing', 'a')], inToolCall: [{ agentId: 'a' }] });
  assert.equal(floorIdle(work), false, 'a quiet session inside a tool call is still mid-turn');
  h.sw.set('chief', [], work, 'shutdown');
  assert.deepEqual(h.fired, []);
});

test('pending + every agent at a turn boundary fires although cards are doing', (t) => {
  const h = harness(t);
  const tasks = [card('d1', 'doing', 'a'), card('d2', 'doing', 'b')];
  const work = floorWork({ ...base, live: [{ agentId: 'a', idle: true }, { agentId: 'b', idle: true }], tasks });
  assert.deepEqual(work.working, [], 'a doing card on an agent between turns holds nothing');
  h.sw.set('chief', tasks, work, 'shutdown');
  assert.deepEqual(h.fired, ['chief']);
});

test('pending + a doing card whose holder has no live session does not hold the restart', (t) => {
  const h = harness(t);
  const work = floorWork({ ...base, live: [], tasks: [card('d1', 'doing', 'a')] });
  assert.deepEqual(work.working, []);
  h.sw.set('chief', [card('d1', 'doing', 'a')], work, 'shutdown');
  assert.deepEqual(h.fired, ['chief']);
});

test('a quiet session with no open tool call is parked, doing card or not; the card resumes after the restart', () => {
  const work = floorWork({ ...base, live: [{ agentId: 'a', idle: false, quietMs: 120_000 }], tasks: [card('d1', 'doing', 'a')] });
  assert.deepEqual(work.working, []);
  assert.deepEqual(work.parked, ['a']);
});

test('pending + a running suite, merge or autobuild waits, then fires', (t) => {
  const h = harness(t);
  const work = { working: [], inToolCall: [], maintenance: ['A merge by bulba is in progress.'] };
  h.sw.set('chief', [], work, 'shutdown');
  assert.deepEqual(h.fired, []);
  h.sw.check({ working: [], inToolCall: [], maintenance: [] });
  assert.deepEqual(h.fired, ['chief']);
});

test('pending holds every wake: mail or a doing card no longer starts a dormant worker', (t) => {
  const h = harness(t);
  h.sw.set('chief', [], { working: [{ agentId: 'x', cards: [] }], inToolCall: [], maintenance: [] }, 'shutdown');
  const state = h.sw.state();
  for (const f of [{ hasMail: true, cards: [card('d', 'doing')] }, { hasMail: false, cards: [card('d', 'doing')] }, { hasMail: true, cards: [] }, { hasMail: false, cards: [card('b')] }]) {
    assert.equal(holdsDormantWake(state, { live: false, ...f }), true, JSON.stringify(f));
    assert.ok(spawnHeldByRestart(state, f), `spawn held: ${JSON.stringify(f)}`);
  }
  assert.equal(holdsDormantWake(state, { live: true, hasMail: false, cards: [card('b')] }), false, 'a live session is the nudger\'s to hold');
});

test('after the restart (no switch) a doing card and queued mail start normally', () => {
  assert.equal(spawnHeldByRestart(null, { hasMail: true, cards: [card('d', 'doing')] }), null);
  assert.equal(holdsDormantWake(null, { live: false, hasMail: false, cards: [card('d', 'doing')] }), false);
});

test('a live session may not start any card while pending: todo, blocked, in-flight or rework', (t) => {
  const h = harness(t);
  const ledger = [card('a', 'doing'), card('t'), card('c', 'blocked'), card('r', 'todo', 'bulba', { sendBacks: 1 })];
  h.sw.set('chief', ledger, { working: [{ agentId: 'bulba', cards: ['a'] }], inToolCall: [], maintenance: [] }, 'shutdown');
  const state = h.sw.state();
  for (const id of ['t', 'c', 'r']) assert.match(restartPendingRefusal(state, id, { status: 'doing' }, ledger) ?? '', /shutdown/i, id);
  assert.equal(restartPendingRefusal(state, 'a', { status: 'doing' }, ledger), null, 'the card it already holds');
  assert.equal(restartPendingRefusal(state, 't', { status: 'blocked' }, ledger), null, 'only a start is refused');
  assert.equal(restartPendingRefusal(null, 't', { status: 'doing' }, ledger), null, 'no switch, no refusal');
});

test('pending queues nudges: a doing card is not nudged, and a Stop closes nothing', () => {
  let seq = 0;
  const pending = new Map();
  const scheduler = { set: (fn) => { pending.set(++seq, fn); return seq; }, clear: (id) => { pending.delete(id); } };
  const ledger = [card('d', 'doing'), card('b')];
  const nudges = [];
  const closes = [];
  const nudger = new TodoNudger({
    facts: (id) => ({ eligible: true, hasMail: false, canClose: true, cards: openCards(id, ledger), finishedCards: [], memoryUpdated: false }),
    nudge: (id, cards) => { nudges.push(cards.map((c) => c.id)); return true; },
    ignored: () => {}, close: (id, cards) => { closes.push(cards.map((c) => c.id)); return true; },
    newWorkHeld: () => true, scheduler
  });
  nudger.begin('bulba', ['d', 'b'], ['d']);
  nudger.noteHook('bulba', 'Stop');
  for (const [id, fn] of [...pending]) { pending.delete(id); fn(); }
  assert.deepEqual(nudges, []);
  assert.deepEqual(closes, []);
});

test('the banner says the restart fires at a turn boundary and doing cards resume after it', () => {
  const text = restartPendingLines({ since: '2026-12-07T16:00:00Z', by: 'chief', inFlight: [], working: [] }).join('\n');
  assert.match(text, /turn/i);
  assert.match(text, /resume/i);
  assert.doesNotMatch(text, /floor is idle/i);
});
