'use strict';

// A worker that ends its turn still holding cards must not sit idle until the 10 minute stall rung.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const ts = require('typescript');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');

const stallLadderMod = loadTs('src/main/stallLadder.ts');
const { runStallLadderBeat, StallLadder } = stallLadderMod;
const { NoProgressWatch, NO_PROGRESS_MS, IDLE_NO_PROGRESS_MS, noProgressPendingWork, campHeldCardIds } = loadTs('src/main/quotaWatch.ts');
const { todoNudgeText, waitingCardLine, cardStartRefusal, cardSetKey, openCards } = loadTs('src/main/todoNudge.ts');
const WAITING_CARD_LINE = waitingCardLine('claude-repl');
const { stallWorkFor, StallSkipLog } = loadTs('src/main/stallWork.ts');
const { tasksOf } = loadTs('src/shared/dormantWake.ts');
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
  assert.match(held, /park it with mcp__camp__patch_my_card waitingOn/);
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

/** main's own readState (the nudge) and stallRows (the beat), run over one stub scope. */
function liftNudgeAndBeat(scope) {
  const sf = ts.createSourceFile('index.ts', indexSource(), ts.ScriptTarget.Latest, true);
  const found = {};
  (function walk(n) {
    if (ts.isFunctionDeclaration(n) && ['stallRows', 'stallWorkOf'].includes(n.name?.text)) found[n.name.text] = n;
    if (ts.isPropertyAssignment(n) && n.name.getText(sf) === 'readState') found.readState = n.initializer;
    ts.forEachChild(n, walk);
  })(sf);
  assert.ok(found.readState && found.stallRows, 'main has the nudge\'s readState and the beat\'s stallRows');
  const source = `${found.stallWorkOf?.getText(sf) ?? ''}\n${found.stallRows.getText(sf)}\nconst readState = ${found.readState.getText(sf)};`;
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const names = new Proxy(scope, {
    has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)),
    get: (t, k) => {
      if (k === Symbol.unscopables) return undefined;
      if (k in t) return t[k];
      throw new ReferenceError(`main code reads ${String(k)}: give the test scope a stub for it`);
    }
  });
  return new Function('scope', `with (scope) {\n${js}\nreturn { readState, stallRows, stallWorkOf };\n}`)(names);
}

test('a worker with two doing cards goes quiet after it answers the nudge: the nudge and the beat key the same work', async () => {
  const doing = (id) => ({ id, title: id, assignee: 'w', status: 'doing' });
  const live = [{ id: 'w', name: 'W', isGod: false, current: {} }];
  const reg = { godId: 'god', agents: { w: { name: 'W', provider: 'claude' } } };
  const ladderNudges = new Map(); const idleStallNudged = new Map();
  const scope = {
    ...stallLadderMod, noProgressPendingWork, campHeldCardIds, cardSetKey, openCards, stallWorkFor, tasksOf, IDLE_NO_PROGRESS_MS,
    live, dormant: [], reg, now: 0, beatTasks: undefined, ladderNudges, idleStallNudged,
    quietHolds: new Map(), quietHoldsLoaded: true, quietHoldsPath: '', quietWaitTold: new Map(), stallSkipLog: new StallSkipLog(), writeQuietHolds: () => {},
    hive: { registry: () => reg, tasks: () => ({ tasks: [doing('A'), doing('B')] }), inbox: () => [], wakingInbox: () => [], heldOff: () => false, appendLog: () => {}, send: () => {}, patchTask: () => true },
    limitRosterAgents: () => ({ live, dormant: [] }), liveSessions: new Map(), readConfig: () => ({}),
    closingTime: { isActive: () => false }, switchingHeld: () => false, checkpointRestarts: new Map(), limitWaits: new Map(),
    agentSdkScheduler: { isRunning: () => false },
    unityBroker: { waitingCardIds: () => new Set() }, stuckEscalator: { holds: () => false, sweepMoved: () => {} },
    // The session was started for A, so a nudge may name only A.
    todoNudger: { nudgeCards: (_id, cards) => cards.filter((c) => c.id === 'A'), quietMs: () => 1000 },
    telemetry: { snapshot: () => ({ usage: [] }) }, offTranscriptUsage: () => undefined, lastWorkAt: () => 50, modelActivityAt: () => 0,
    stallLadder: { state: () => 'ok' }, agentAtRest: () => true,
    stallNudgeHandler: { nudge: async () => 'nudge' }, restartStalled: () => {}, releaseStalled: () => {}
  };
  const { readState, stallRows } = liftNudgeAndBeat(scope);
  const [before] = [...stallRows()];
  assert.deepEqual(before.pending.taskIds, ['A'], 'the beat watches only the session card');
  const handler = createStallNudgeHandler({
    getProxy: () => undefined, probe: async () => ({ ok: true, durationMs: 0 }), restartProxy: async () => null, readState,
    recordIdleNudged: (id, k) => idleStallNudged.set(id, k), recordLadderNudge: (id, r) => ladderNudges.set(id, r),
    sendNudge: () => true, logProxyRestart: () => {}
  });
  assert.equal(await handler.nudge('w', 'no model activity'), 'nudge');
  // A minute later the worker has run a turn (quietMs) and done no work.
  scope.now = ladderNudges.get('w').at + 60_000;
  const [after] = [...stallRows()];
  assert.equal(after.pending, null, 'the beat matches the recorded nudge and stops watching the worker');
  assert.equal(after.thresholdMs, undefined, 'the short idle window is not used twice for the same work');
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

test('a roster limit wait does not silence the ladder while that agent has a headless wake running', () => {
  let running = true;
  const scope = {
    stallWorkFor, openCards, campHeldCardIds, readConfig: () => ({ agentSdkAgents: ['w'] }),
    closingTime: { isActive: () => false }, switchingHeld: () => false, checkpointRestarts: new Map(),
    limitWaits: new Map([['w', { provider: 'claude' }]]), agentSdkScheduler: { isRunning: (id) => id === 'w' && running },
    hive: { inbox: () => [], wakingInbox: () => [], heldOff: () => false }, unityBroker: { waitingCardIds: () => new Set() }, stuckEscalator: { holds: () => false },
    todoNudger: { nudgeCards: (_id, cards) => cards }, stallRows: undefined, live: [], stallNudgeHandler: {}
  };
  const { stallWorkOf } = liftNudgeAndBeat(scope);
  const tasks = [{ id: 'A', title: 'A', assignee: 'w', status: 'doing' }];
  assert.deepEqual(stallWorkOf('w', tasks, false, 0).pending?.taskIds, ['A']);
  running = false;
  assert.equal(stallWorkOf('w', tasks, false, 0).pending, null, 'no wake running: the limit wait holds the ladder');
});
