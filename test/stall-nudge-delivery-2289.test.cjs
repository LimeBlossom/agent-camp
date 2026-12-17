'use strict';

// Card 2289: the stall ladder's nudge rung counts only when a nudge was actually typed; the Camp wiring
// (deliverStallNudge -> createStallNudgeHandler -> createStallActs -> runStallLadderBeat) driven end to end.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const {
  StallLadder, runStallLadderBeat, deliverStallNudge, createStallNudgeHandler, createStallActs,
  restartStalledAgent, releaseStalledCards
} = loadTs('src/main/stallLadder.ts');
const { NoProgressWatch } = loadTs('src/main/quotaWatch.ts');

const RUNG = 10 * 60_000;
const T0 = 1_000_000;
const flush = () => new Promise((r) => setImmediate(r));

function plainRow(calls, nudge) {
  return {
    id: 'w', pending: { taskIds: ['a'], messageIds: [] }, activity: 5, live: true, isBoss: false, quotaBlocked: false,
    reason: () => 'no model activity', unstarted: () => ['a'],
    act: { nudge, restart: () => calls.push('restart'), release: (ids) => calls.push('release:' + ids.join(',')), escalate: () => calls.push('escalate') }
  };
}

test('nudgeMissed moves a nudged episode on to restarted, and nothing else', () => {
  const l = new StallLadder({ rungMs: RUNG });
  assert.equal(l.nudgeMissed('w', T0), false);
  l.start('w', T0, 5);
  assert.equal(l.nudgeMissed('w', T0), false, 'a stalled episode has not taken its nudge rung');
  l.step({ id: 'w', now: T0, activity: 5, live: true, isBoss: false, quotaBlocked: false });
  assert.equal(l.nudgeMissed('w', T0), true);
  assert.equal(l.state('w'), 'restarted');
  assert.equal(l.nudgeMissed('w', T0), false);
});

test('beat: an undelivered nudge (sync false) restarts in the same beat', () => {
  const watch = new NoProgressWatch();
  const l = new StallLadder({ rungMs: RUNG });
  const calls = [];
  const row = plainRow(calls, () => { calls.push('nudge'); return false; });
  runStallLadderBeat(watch, l, T0, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + RUNG, [row], { held: false });
  assert.deepEqual(calls, ['nudge', 'restart']);
  assert.equal(l.state('w'), 'restarted');
});

test('beat: an undelivered nudge (async false) restarts once it settles; a delivered one waits its rung', async () => {
  const watch = new NoProgressWatch();
  const l = new StallLadder({ rungMs: RUNG });
  const calls = [];
  let delivered = false;
  const row = plainRow(calls, async () => { calls.push('nudge'); return delivered; });
  runStallLadderBeat(watch, l, T0, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + RUNG, [row], { held: false });
  await flush();
  assert.deepEqual(calls, ['nudge', 'restart']);

  const l2 = new StallLadder({ rungMs: RUNG });
  const calls2 = [];
  delivered = true;
  const w2 = new NoProgressWatch();
  const row2 = plainRow(calls2, async () => { calls2.push('nudge'); return true; });
  runStallLadderBeat(w2, l2, T0, [row2], { held: false });
  runStallLadderBeat(w2, l2, T0 + RUNG, [row2], { held: false });
  await flush();
  assert.deepEqual(calls2, ['nudge']);
  assert.equal(l2.state('w'), 'nudged');
});

test('beat: a nudge that settles after the episode cleared restarts nothing', async () => {
  const watch = new NoProgressWatch();
  const l = new StallLadder({ rungMs: RUNG });
  const calls = [];
  let settle;
  const row = plainRow(calls, () => new Promise((r) => { settle = r; }));
  runStallLadderBeat(watch, l, T0, [row], { held: false });
  runStallLadderBeat(watch, l, T0 + RUNG, [row], { held: false });
  l.clear('w');
  settle(false);
  await flush();
  assert.deepEqual(calls, []);
});

function sendDeps(o = {}) {
  const log = [];
  const deps = {
    pty: () => ('pty' in o ? o.pty : 'p1'),
    todoCards: (_id, ids) => (o.todoCards ?? ids.map((id) => ({ id }))),
    sendTodo: (_id, cards) => { log.push(['todo', cards.map((c) => c.id)]); return o.sendTodo ?? true; },
    sendInbox: (pty, _id, ids) => { log.push(['inbox', pty, ids]); return Promise.resolve(o.sendInbox ?? true); },
    log: (id, rung, extra) => log.push(['rung', id, rung, extra.reason]),
    logUndelivered: (id, extra) => log.push(['undelivered', id, extra.pty])
  };
  return { deps, log };
}

test('deliverStallNudge: no pty types nothing, logs no nudge rung, reports undelivered', async () => {
  const { deps, log } = sendDeps({ pty: undefined });
  assert.equal(await deliverStallNudge('w', 'r', { taskIds: ['a'], messageIds: ['m'] }, deps), false);
  assert.deepEqual(log, [['undelivered', 'w', false]]);
});

test('deliverStallNudge: only card work whose todo nudge the guard withholds is undelivered', async () => {
  const { deps, log } = sendDeps({ todoCards: [] });
  assert.equal(await deliverStallNudge('w', 'r', { taskIds: ['a'], messageIds: [] }, deps), false);
  assert.deepEqual(log, [['undelivered', 'w', true]]);
  const refused = sendDeps({ sendTodo: false });
  assert.equal(await deliverStallNudge('w', 'r', { taskIds: ['a'], messageIds: [] }, refused.deps), false);
  assert.deepEqual(refused.log.at(-1), ['undelivered', 'w', true]);
});

test('deliverStallNudge: a sent todo or inbox nudge logs the rung and reports delivered', async () => {
  const todo = sendDeps();
  assert.equal(await deliverStallNudge('w', 'r', { taskIds: ['a'], messageIds: [] }, todo.deps), true);
  assert.deepEqual(todo.log, [['todo', ['a']], ['rung', 'w', 'nudge', 'r']]);
  const inbox = sendDeps({ sendTodo: false });
  assert.equal(await deliverStallNudge('w', 'r', { taskIds: ['a'], messageIds: ['m'] }, inbox.deps), true);
  assert.deepEqual(inbox.log, [['todo', ['a']], ['inbox', 'p1', ['m']], ['rung', 'w', 'nudge', 'r']]);
});

/** Camp's stall wiring as index.ts composes it, with the hive, the pty table and the restarter faked. */
function camp(o = {}) {
  const rows = [];
  const patches = [];
  const restarts = [];
  const mails = [];
  const state = { pty: 'pty' in o ? o.pty : 'p1', quota: !!o.quota };
  const logRung = (id, rung, extra) => rows.push({ id, rung, ...extra });
  const nudgeStalled = (id, reason, work) => deliverStallNudge(id, reason, work, {
    pty: () => state.pty,
    todoCards: (_id, ids) => ids.map((x) => ({ id: x })),
    sendTodo: () => true,
    sendInbox: () => Promise.resolve(true),
    log: logRung,
    logUndelivered: (aid, extra) => rows.push({ id: aid, rung: 'undelivered', pty: extra.pty })
  });
  const handler = createStallNudgeHandler({
    getProxy: () => undefined,
    probe: async () => ({ ok: true, durationMs: 0 }),
    restartProxy: async () => null,
    readState: () => ({ live: true, pending: { taskIds: ['a'], messageIds: [] }, pendingKey: 'a', waitKey: 'a|v', activityAt: 5, workAt: 5, now: T0 }),
    recordIdleNudged: () => {},
    recordLadderNudge: () => {},
    sendNudge: nudgeStalled,
    logProxyRestart: () => {}
  });
  const act = createStallActs('w', {
    nudger: handler,
    restart: (id, reason) => restartStalledAgent(id, reason, 'boss', (_g, opts) => { restarts.push(opts); return Promise.resolve(); }, logRung, (e) => { throw e; }),
    release: (id, ids) => releaseStalledCards(id, ids, (cid, patch) => patches.push([cid, patch.assignment]), logRung, () => ({ status: 'todo' }), 'released', () => {}),
    escalate: (id, reason) => { logRung(id, 'escalate', { reason }); mails.push(reason); }
  });
  const row = () => ({
    id: 'w', pending: { taskIds: ['a'], messageIds: [] }, activity: 5, live: true, isBoss: false,
    get quotaBlocked() { return state.quota; },
    reason: () => 'no model activity', unstarted: () => ['a'], act
  });
  const watch = new NoProgressWatch();
  const ladder = new StallLadder({ rungMs: RUNG });
  const beat = async (t) => { runStallLadderBeat(watch, ladder, t, [row()], { held: false }); await flush(); };
  return { rows, patches, restarts, mails, state, ladder, beat };
}

test('wiring: a live worker climbs nudge -> restart -> release -> escalate, one rung per window', async () => {
  const c = camp();
  await c.beat(T0);
  await c.beat(T0 + RUNG);
  assert.deepEqual(c.rows.map((r) => r.rung), ['nudge']);
  await c.beat(T0 + 2 * RUNG);
  assert.deepEqual(c.rows.map((r) => r.rung), ['nudge', 'restart']);
  assert.equal(c.restarts[0].force, true);
  await c.beat(T0 + 3 * RUNG);
  assert.deepEqual(c.patches, [['a', 'pool']]);
  await c.beat(T0 + 4 * RUNG);
  assert.deepEqual(c.rows.map((r) => r.rung), ['nudge', 'restart', 'release', 'escalate']);
  assert.equal(c.mails.length, 1);
});

test('wiring: with no pty the nudge rung is not spent: restart in the same beat, then release, escalate', async () => {
  const c = camp({ pty: undefined });
  await c.beat(T0);
  await c.beat(T0 + RUNG);
  assert.deepEqual(c.rows.map((r) => r.rung), ['undelivered', 'restart']);
  assert.equal(c.restarts.length, 1);
  await c.beat(T0 + 2 * RUNG);
  assert.deepEqual(c.patches, [['a', 'pool']]);
  await c.beat(T0 + 3 * RUNG);
  assert.deepEqual(c.rows.map((r) => r.rung), ['undelivered', 'restart', 'release', 'escalate']);
});

test('wiring: the quota getter sends a stall straight to the one escalation', async () => {
  const c = camp({ quota: true });
  await c.beat(T0);
  await c.beat(T0 + RUNG);
  assert.deepEqual(c.rows.map((r) => r.rung), ['escalate']);
  assert.equal(c.restarts.length, 0);
});

test('index.ts builds its nudge from deliverStallNudge and its rung acts from createStallActs', () => {
  const src = indexSource();
  const nudge = src.slice(src.indexOf('function nudgeStalled('), src.indexOf('function restartStalled('));
  assert.match(nudge, /return deliverStallNudge\(/);
  assert.doesNotMatch(nudge, /logStallRung\(agentId, 'nudge'/, 'the nudge rung is logged by deliverStallNudge only when sent');
  assert.match(src, /sendNudge: \(agentId, reason, pending\) => nudgeStalled\(agentId, reason, pending\)/);
  assert.match(src, /act: createStallActs\(a\.id, \{\s*nudger: stallNudgeHandler,\s*restart: restartStalled,\s*release: releaseStalled,/);
});
