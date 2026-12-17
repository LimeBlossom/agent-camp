'use strict';

// A worker that ends its turn still holding cards must not sit idle until the 10 minute stall rung.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { runStallLadderBeat, StallLadder } = loadTs('src/main/stallLadder.ts');
const { NoProgressWatch, NO_PROGRESS_MS, IDLE_NO_PROGRESS_MS } = loadTs('src/main/quotaWatch.ts');
const { todoNudgeText, WAITING_CARD_LINE, cardStartRefusal } = loadTs('src/main/todoNudge.ts');
const { answeredWithoutWork, createStallNudgeHandler, stallGate } = loadTs('src/main/stallLadder.ts');

const T0 = 1_000_000;
function row(calls, over = {}) {
  return {
    id: 'w', pending: { taskIds: ['a'], messageIds: [] }, activity: 5, live: true, isBoss: false, quotaBlocked: false,
    reason: () => 'no model activity', unstarted: () => [],
    act: { nudge: () => calls.push('nudge'), restart: () => calls.push('restart'), release: () => {}, escalate: () => {} },
    ...over
  };
}

test('an idle row with the short window is nudged after IDLE_NO_PROGRESS_MS, a busy one waits the full window', () => {
  assert.ok(IDLE_NO_PROGRESS_MS < NO_PROGRESS_MS);
  const idle = []; const busy = [];
  const wi = new NoProgressWatch(); const li = new StallLadder({ rungMs: NO_PROGRESS_MS });
  const wb = new NoProgressWatch(); const lb = new StallLadder({ rungMs: NO_PROGRESS_MS });
  for (const t of [T0, T0 + IDLE_NO_PROGRESS_MS]) {
    runStallLadderBeat(wi, li, t, [row(idle, { thresholdMs: IDLE_NO_PROGRESS_MS })], { held: false });
    runStallLadderBeat(wb, lb, t, [row(busy)], { held: false });
  }
  assert.deepEqual(idle, ['nudge']);
  assert.deepEqual(busy, []);
});

test('the nudge tells a worker to park any card that waits on something outside it', () => {
  const text = todoNudgeText([{ id: 'c1', status: 'todo', title: 'Live check' }], '/o');
  assert.ok(text.includes(WAITING_CARD_LINE));
  assert.match(WAITING_CARD_LINE, /todo or doing: park it/);
  assert.match(WAITING_CARD_LINE, /"waitingOn":\{"kind":"restart"/);
});

test('a refused card start names the doing cards that would stop the restart', () => {
  const held = cardStartRefusal('next', ['a', 'b']);
  assert.match(held, /cannot restart you while you hold cards in doing: `a`, `b`/);
  assert.match(held, /park it with patch_my_card waitingOn/);
  assert.doesNotMatch(held, /"blocked"/);
  assert.doesNotMatch(cardStartRefusal('next', []), /hold cards in doing/);
});

test('a worker that answered a ladder nudge with no work on unchanged cards is waiting, not stalled', () => {
  const rec = { key: 'k', at: 100, workAt: 50 };
  assert.equal(answeredWithoutWork(rec, 'k', 200, 50, true), true);
  assert.equal(answeredWithoutWork(rec, 'k', 90, 50, true), false, 'no turn since the nudge: a real stall');
  assert.equal(answeredWithoutWork(rec, 'k', 200, 150, true), false, 'it did work');
  assert.equal(answeredWithoutWork(rec, 'k2', 200, 50, true), false, 'its cards changed');
  assert.equal(answeredWithoutWork(rec, 'k', 200, 50, false), false, 'mid-turn');
  assert.equal(answeredWithoutWork(undefined, 'k', 200, 50, true), false);
});

test('a worker escalating its own card is restarted fresh on it; a real ladder nudge arms the answered-without-work gate', async () => {
  const hive = hiveSource();
  assert.match(hive, /plan\.patch\.escalation && before\?\.assignee === sender && this\.isLive\(sender\)\) \{\n\s+this\.appendLog\(\{ kind: 'self-escalation-restart'[^\n]*\n\s+this\.startFresh\(sender, String\(plan\.id\), true\)/);
  assert.match(cardStartRefusal('c', ['a']), /cannot restart you while you hold cards in doing/);
  const ladderNudges = new Map(); const idle = new Map(); const sent = [];
  const handler = createStallNudgeHandler({
    getProxy: () => undefined, probe: async () => ({ ok: true, durationMs: 0 }), restartProxy: async () => null,
    readState: () => ({ live: true, pending: { taskIds: ['a'], messageIds: [] }, pendingKey: 'a', waitKey: 'a|s1', activityAt: 10, workAt: 50, now: 100 }),
    recordIdleNudged: (id, k) => idle.set(id, k), recordLadderNudge: (id, r) => ladderNudges.set(id, r),
    sendNudge: (id, reason) => sent.push([id, reason]), logProxyRestart: () => {}
  });
  assert.equal(await handler.nudge('w', 'no model activity'), 'nudge');
  assert.deepEqual(sent, [['w', 'no model activity']]);
  const rec = ladderNudges.get('w');
  assert.deepEqual(rec, { key: 'a|s1', at: 100, workAt: 50 });
  assert.equal(answeredWithoutWork(rec, 'a|s1', 200, 50, true), true, 'turn after nudge, no work: waiting');
  assert.equal(answeredWithoutWork(rec, 'a|s1', 200, 150, true), false, 'it did work: keep laddering');
  assert.equal(idle.get('w'), 'a');
});

test('the beat gate: short window once per pending set, quiet agents drop out, atRest runs lazily and once', () => {
  const P = { taskIds: ['a'], messageIds: [] };
  let restCalls = 0, answeredCalls = 0;
  const gate = (o = {}) => { restCalls = 0; answeredCalls = 0; return stallGate({ pending: P, isBoss: false, live: true, nudgedKey: undefined, pendingKey: 'a', atRest: () => { restCalls++; return true; }, answered: () => { answeredCalls++; return false; }, ...o }); };
  let g = gate();
  assert.deepEqual([g.quiet, g.ladderPending, g.idleFirst], [false, P, true]);
  assert.equal(restCalls, 1, 'atRest is evaluated once even though quiet and the idle window both need it');
  assert.equal(gate({ nudgedKey: 'a' }).idleFirst, false, 'already nudged this set');
  assert.equal(gate({ nudgedKey: 'b' }).idleFirst, true, 'new pending set');
  assert.equal(gate({ isBoss: true }).idleFirst, false);
  assert.equal(gate({ atRest: () => false }).idleFirst, false);
  g = gate({ answered: () => true });
  assert.deepEqual([g.quiet, g.ladderPending, g.idleFirst], [true, null, false], 'answered with no work: the ladder stops watching');
  assert.equal(gate({ answered: () => true, atRest: () => false }).quiet, false, 'not at rest is never quiet');
  for (const o of [{ isBoss: true }, { live: false }]) { gate(o); assert.equal(restCalls, 0, 'boss or dormant agent never pays for atRest'); assert.equal(answeredCalls, 0); }
  gate({ pending: null }); assert.equal(restCalls, 0, 'nothing pending never pays for atRest');
  gate({ nudgedKey: 'a' }); assert.equal(answeredCalls, 1);
});
