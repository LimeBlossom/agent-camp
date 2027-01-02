'use strict';

/**
 * Card 2423: while a restart or shutdown is pending no new turn starts. On 12-08 (11:34 CST) Lime set a pending
 * shutdown with three workers mid-step; one finished its step and went idle, and at 11:39 the stall ladder's rung-1
 * nudge typed a todo nudge into it (sendTodoNudge, past the todo nudger's own hold), so it started its next card and
 * held the shutdown up. Every wake path now asks one check of the pending state (newTurnHeld in restartPending.ts,
 * read in main only through turnsHeld()), so a new path cannot skip it. A turn already running is never touched: it
 * finishes as now, and an agent at rest counts as drained.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { RestartPending, floorWork, newTurnHeld, holdsDormantWake } = loadTs('src/main/restartPending.ts');
const { StallLadder, runStallLadderBeat, deliverStallNudge, restartStalledAgent } = loadTs('src/main/stallLadder.ts');
const { NoProgressWatch } = loadTs('src/main/quotaWatch.ts');
const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
const { TodoNudger, openCards, todoNudgeText } = loadTs('src/main/todoNudge.ts');
const { planPoolClaim, settlePoolPass, PoolStallMail, PoolStallWatch, StartInFlightWatch, workerOnlyWaitsOnLime } = loadTs('src/main/poolAssignment.ts');
const { poolWakeRefusal, poolWorkerOnHold, poolWorkerHoldWhy } = loadTs('src/main/poolWakeRetry.ts');
const { rosterIdsOf, mailWakesAgent } = loadTs('src/shared/dormantWake.ts');
const { campToolEngine } = loadTs('src/shared/campToolCall.ts');
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');
const { batchConfig } = loadTs('src/shared/smallLane.ts');
const { workerNeeds } = loadTs('src/shared/cardNeeds.ts');
const { isOpenAsk } = loadTs('src/shared/taskLedger.ts');

const RUNG = 10 * 60_000;
const T0 = 1_000_000;
const NEXT = 'wwr-consent-timezone-signal';
const READY = { branch: 'grookey/red', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const { indexSource } = require('../test-support/main-source.cjs');
/** The source from `start` to the first `end` after it. */
function body(src, start, end = '\n}\n') {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `${start} not found`);
  const j = src.indexOf(end, i);
  return src.slice(i, j < 0 ? undefined : j + end.length);
}

function switchFor(t, fired = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turns-held-'));
  t.after(() => rmTree(root));
  const sw = new RestartPending({
    root: () => root,
    fire: (by, kind) => { fired.push(kind); return { ok: true }; },
    released: () => {},
    mailBoss: () => {},
    log: () => {},
    now: () => new Date('2026-12-08T17:34:15.000Z')
  });
  return { sw, fired };
}

const busy = (...ids) => ({ working: ids.map((agentId) => ({ agentId, cards: [] })), inToolCall: [], maintenance: [] });

// ---- 2. the one shared check --------------------------------------------

test('newTurnHeld is true for a pending shutdown, false with none (a restart cannot be set since card 2420)', (t) => {
  assert.equal(newTurnHeld(null), false);
  const { sw } = switchFor(t);
  sw.set('lime', [], busy('bulbasaur'), 'shutdown');
  assert.equal(newTurnHeld(sw.state()), true, 'a pending shutdown holds new turns');
  sw.cancel('lime');
  assert.equal(newTurnHeld(sw.state()), false, 'cancelled: released');
  assert.equal(sw.set('chief', [], busy('bulbasaur'), 'restart').ok, false, 'a restart hold is refused');
  assert.equal(newTurnHeld(sw.state()), false, 'nothing pending: nothing held');
});

test('a dormant wake is held by the same check', (t) => {
  assert.match(body(read('src/main/restartPending.ts'), 'export function holdsDormantWake('), /newTurnHeld\(state\)/);
  const { sw } = switchFor(t);
  sw.set('lime', [], busy('bulbasaur'), 'shutdown');
  assert.equal(holdsDormantWake(sw.state(), { live: false, hasMail: true, cards: [] }), true);
  assert.equal(holdsDormantWake(sw.state(), { live: true, hasMail: true, cards: [] }), false, 'a live session is the nudge gates\' to hold');
});

test('main reads the pending state for a wake only through turnsHeld()', () => {
  const src = indexSource();
  assert.match(body(src, 'function turnsHeld('), /newTurnHeld\(restartPending\.state\(\)\)/);
  assert.deepEqual(src.match(/restartPending\.isOn\(\)/g) ?? [], [], 'no wake path asks the switch past the shared check');
  // Card 914: it runs whenever a switch is set, so a shutdown still in its gate phase notices the gate end.
  assert.match(body(src, 'function checkRestartPending('), /if \(!restartPending\.state\(\) \|\| restartPendingTimer\) return;/);
});


// ---- main's own code, run against stubs ------------------------------------
// index.ts cannot be imported (Electron), so these tests parse it and run the statements that hold each wake gate,
// with every name they read outside themselves taken from a stub scope. The gate code that runs is main's own, so an
// inverted or skipped check fails here; a name the scope lacks throws, naming it.
const mainSf = ts.createSourceFile('index.ts', indexSource(), ts.ScriptTarget.Latest, true);
const toJs = (source) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
/** An expression's source as JS, without the statement's trailing semicolon. */
const exprJs = (node) => toJs(`(${node.getText(mainSf)})`).trim().replace(/;$/, '');
function mainStatement(prefix) {
  const node = mainSf.statements.find((s) => s.getText(mainSf).startsWith(prefix));
  assert.ok(node, `index.ts has no statement starting ${prefix}`);
  return node;
}
function stubScope(scope) {
  return new Proxy(scope, {
    has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)),
    get: (t, k) => {
      if (k === Symbol.unscopables) return undefined;
      if (k in t) return t[k];
      throw new ReferenceError(`main code reads ${String(k)}: give the test scope a stub for it`);
    }
  });
}
/** Runs the statements of index.ts that start with `prefixes`, returning the bindings named in `names`. */
function liftMain(prefixes, names, scope) {
  const code = toJs(prefixes.map((p) => mainStatement(p).getText(mainSf)).join('\n'));
  return new Function('scope', `with (scope) {\n${code}\nreturn { ${names.join(', ')} };\n}`)(stubScope(scope));
}
/** The value main gives `prop` in the options object of the statement starting with `prefix`. */
function liftOption(prefix, prop, scope) {
  let found;
  (function walk(n) {
    if (!found && ts.isPropertyAssignment(n) && n.name.getText(mainSf) === prop) found = n.initializer;
    else if (!found) ts.forEachChild(n, walk);
  })(mainStatement(prefix));
  assert.ok(found, `${prefix} sets no ${prop}`);
  return new Function('scope', `with (scope) { return (${exprJs(found)}); }`)(stubScope(scope));
}
/** Evaluates main's own call to `callee` inside the statement starting with `prefix`. */
function liftCall(prefix, callee, scope) {
  let found;
  (function walk(n) {
    if (!found && ts.isCallExpression(n) && n.expression.getText(mainSf) === callee) found = n;
    else if (!found) ts.forEachChild(n, walk);
  })(mainStatement(prefix));
  assert.ok(found, `${prefix} never calls ${callee}`);
  return new Function('scope', `with (scope) { return (${exprJs(found)}); }`)(stubScope(scope));
}
/** main's turnsHeld() over a real switch, so every lifted gate asks the real shared check. */
function heldScope(t) {
  const { sw, fired } = switchFor(t);
  const hold = (on) => on ? sw.set('lime', [], busy('bulbasaur'), 'shutdown') : sw.cancel('lime');
  return { sw, fired, hold, scope: { newTurnHeld, restartPending: { state: () => sw.state() } } };
}

// ---- (a) the stall ladder -----------------------------------------------

function row(calls, over = {}) {
  const id = over.id ?? 'grookey';
  return {
    id, pending: { taskIds: [NEXT], messageIds: [] }, activity: 5, live: true, isBoss: false, quotaBlocked: false,
    reason: () => 'no model activity', unstarted: () => [NEXT],
    act: {
      nudge: () => calls.push(`${id}:nudge`), restart: () => calls.push(`${id}:restart`),
      release: () => calls.push(`${id}:release`), escalate: () => calls.push(`${id}:escalate`)
    },
    ...over
  };
}

test('(a) under the hold the ladder takes no rung: an idle live worker, a dormant one and the Boss stay untouched', () => {
  const watch = new NoProgressWatch();
  const ladder = new StallLadder({ rungMs: RUNG });
  const calls = [];
  const rows = [row(calls), row(calls, { id: 'tepig', live: false }), row(calls, { id: 'boss', isBoss: true })];
  for (let k = 0; k <= 5; k++) runStallLadderBeat(watch, ladder, T0 + k * RUNG, rows, { held: true });
  assert.deepEqual(calls, [], 'no nudge, restart, release or Boss mail while the hold is on');
  for (const r of rows) assert.equal(ladder.state(r.id), 'ok');
});

test('(a) a hold set mid-episode stops the climb: the nudged worker is not restarted', () => {
  const watch = new NoProgressWatch();
  const ladder = new StallLadder({ rungMs: RUNG });
  const calls = [];
  const r = row(calls);
  runStallLadderBeat(watch, ladder, T0, [r], { held: false });
  runStallLadderBeat(watch, ladder, T0 + RUNG, [r], { held: false });
  assert.deepEqual(calls, ['grookey:nudge'], 'before the hold the ladder nudges as now');
  runStallLadderBeat(watch, ladder, T0 + 2 * RUNG, [r], { held: true });
  runStallLadderBeat(watch, ladder, T0 + 3 * RUNG, [r], { held: true });
  assert.deepEqual(calls, ['grookey:nudge'], 'no restart and no release under the hold');
  assert.equal(ladder.state('grookey'), 'ok', 'the hold ends the episode');
});

test('(a) a lifted hold times a fresh stall window: no nudge the moment the hold is cancelled', () => {
  const watch = new NoProgressWatch();
  const ladder = new StallLadder({ rungMs: RUNG });
  const calls = [];
  const r = row(calls);
  for (let k = 0; k <= 3; k++) runStallLadderBeat(watch, ladder, T0 + k * RUNG, [r], { held: true });
  runStallLadderBeat(watch, ladder, T0 + 4 * RUNG, [r], { held: false });
  runStallLadderBeat(watch, ladder, T0 + 5 * RUNG - 1, [r], { held: false });
  assert.deepEqual(calls, []);
  runStallLadderBeat(watch, ladder, T0 + 5 * RUNG, [r], { held: false });
  assert.deepEqual(calls, ['grookey:nudge']);
});

test('(a) main\'s own ladder beat takes no rung for an idle worker under the hold, and does once it lifts', (t) => {
  const h = heldScope(t);
  const { turnsHeld } = liftMain(['function turnsHeld('], ['turnsHeld'], h.scope);
  const calls = [];
  const scope = { runStallLadderBeat, noProgressWatch: new NoProgressWatch(), stallLadder: new StallLadder({ rungMs: RUNG }),
    now: T0, stallRows: () => [row(calls)], turnsHeld };
  h.hold(true);
  for (let k = 0; k <= 3; k++) liftCall('async function limitBeat(', 'runStallLadderBeat', { ...scope, now: T0 + k * RUNG });
  assert.deepEqual(calls, [], 'held: no rung');
  h.hold(false);
  for (let k = 4; k <= 5; k++) liftCall('async function limitBeat(', 'runStallLadderBeat', { ...scope, now: T0 + k * RUNG });
  assert.deepEqual(calls, ['grookey:nudge'], 'released: the stall is seen afresh and rung 1 fires');
});

/** main's nudgeStalled and sendTodoNudge, typing into a fake renderer. */
function nudgeRig(t) {
  const h = heldScope(t);
  const s = { rungs: [], typed: [], inbox: [], logs: [] };
  const cards = [{ id: NEXT, title: 'Next card', assignee: 'grookey', status: 'todo' }];
  const scope = {
    ...h.scope,
    logStallRung: (id, rung) => s.rungs.push(`${id}:${rung}`),
    tasksOf: (all) => all,
    hive: { tasks: () => cards, root: () => '/hive', appendLog: (r) => s.logs.push(r.kind), registry: () => ({ agents: { grookey: { provider: 'claude' } } }), agentProvider: () => 'claude', heldOff: () => false, wakingInbox: () => s.inboxMail ?? [] },
    campToolEngine,
    ptyForAgent: () => 'pty-1',
    nudgeWorker: async (pty, id, ids) => { s.inbox.push(...ids); return true; },
    deliverStallNudge,
    todoNudger: { nudgeCards: (id, cards) => cards },
    openCards,
    stuckEscalator: { holds: () => false, nudged: () => {} },
    liveWebContents: () => ({ send: (channel, p) => s.typed.push(`${channel}:${p.agentId}`) }),
    join: path.join,
    hookServer: { lostSends: { lostFor: () => undefined } },
    isResidentAgent: () => false,
    readConfig: () => ({}),
    todoNudgeText
  };
  const fns = liftMain(['function turnsHeld(', 'function nudgeStalled(', 'function sendTodoNudge('], ['nudgeStalled', 'sendTodoNudge'], scope);
  return { ...h, s, cards, ...fns };
}
const stalled = { taskIds: [NEXT], messageIds: ['m1'] };

test('(a) main\'s rung-1 sender does nothing under the hold: no rung logged, no todo nudge typed, no inbox nudge', async (t) => {
  const r = nudgeRig(t);
  r.hold(true);
  assert.equal(await r.nudgeStalled('grookey', 'no model activity', stalled), false, 'the ladder is told nothing was sent');
  assert.deepEqual(r.s, { rungs: [], typed: [], inbox: [], logs: [] }, 'not even an undelivered row');
  r.hold(false);
  assert.equal(await r.nudgeStalled('grookey', 'no model activity', stalled), true);
  assert.deepEqual(r.s, { rungs: ['grookey:nudge'], typed: ['hive:todoNudge:grookey'], inbox: ['m1'], logs: ['todo-nudge'] },
    'without the hold the same call nudges, so the hold is what stopped it');
});

test('(a) a hold set during the beat: main\'s held nudge is not read as missed, so no restart and no restart row', async (t) => {
  const r = nudgeRig(t);
  const restarts = [];
  const { turnsHeld, restartStalled } = liftMain(['function turnsHeld(', 'function restartStalled('], ['turnsHeld', 'restartStalled'], {
    ...r.scope,
    restartStalledAgent,
    hive: { registry: () => ({ godId: 'boss', agents: {} }) },
    agentRestarter: { restart: async (god, o) => { restarts.push(o.agentId); } },
    logStallRung: (id, rung) => r.s.rungs.push(`${id}:${rung}`)
  });
  const run = async (setHold) => {
    const watch = new NoProgressWatch();
    const ladder = new StallLadder({ rungMs: RUNG });
    const pending = { taskIds: [NEXT], messageIds: ['m1'] };
    const stalled = row([], { pending, act: {
      nudge: (reason) => { if (setHold) r.hold(true); return setHold ? r.nudgeStalled('grookey', reason, pending) : Promise.resolve(false); },
      restart: (reason) => restartStalled('grookey', reason), release: () => {}, escalate: () => {}
    } });
    runStallLadderBeat(watch, ladder, T0, [stalled], { held: turnsHeld });
    runStallLadderBeat(watch, ladder, T0 + RUNG, [stalled], { held: turnsHeld });
    await new Promise((res) => setImmediate(res));
    return ladder.state('grookey');
  };
  assert.equal(await run(true), 'ok', 'the hold ends the episode instead of climbing');
  assert.deepEqual(restarts, [], 'no forced restart of the idle session');
  assert.ok(!r.s.rungs.includes('grookey:restart'), 'no restart row logged under the pending shutdown');
  r.hold(false);
  assert.equal(await run(false), 'restarted', 'without the hold an undelivered nudge still climbs to the restart');
  assert.deepEqual(restarts, ['grookey'], 'so the hold, not the rig, is what stopped it');
});

test('(a) main\'s rung-2 restart kills no session under the hold', (t) => {
  const h = heldScope(t);
  const restarts = [];
  const rungs = [];
  const { restartStalled } = liftMain(['function turnsHeld(', 'function restartStalled('], ['restartStalled'], {
    ...h.scope,
    restartStalledAgent,
    hive: { registry: () => ({ godId: 'boss', agents: {} }) },
    agentRestarter: { restart: async (god, o) => { restarts.push(o.agentId); } },
    logStallRung: (id, rung) => rungs.push(`${id}:${rung}`)
  });
  h.hold(true);
  assert.equal(restartStalled('grookey', 'no model activity'), false);
  assert.deepEqual([restarts, rungs], [[], []], 'held: no restart, no row');
  h.hold(false);
  assert.equal(restartStalled('grookey', 'no model activity'), true);
  assert.deepEqual([restarts, rungs], [['grookey'], ['grookey:restart']]);
});

// ---- (b) the todo nudge -------------------------------------------------

test('(b) main\'s sendTodoNudge types nothing under the hold; Lime\'s own tile nudge still goes', (t) => {
  const r = nudgeRig(t);
  r.hold(true);
  assert.equal(r.sendTodoNudge('grookey', r.cards), false);
  assert.deepEqual(r.s.typed, [], 'held: nothing typed');
  assert.equal(r.sendTodoNudge('grookey', r.cards, { manual: true }), true);
  assert.deepEqual(r.s.typed, ['hive:todoNudge:grookey'], 'a manual nudge is a user start');
  r.hold(false);
  assert.equal(r.sendTodoNudge('grookey', r.cards), true);
  assert.equal(r.s.typed.length, 2, 'released: the automatic nudge goes');
});

test('(b) main\'s todo nudger sends nothing when a worker stops under the hold, and nudges once it lifts', (t) => {
  const h = heldScope(t);
  const pending = [];
  const scheduler = { set: (fn) => pending.push(fn), clear: () => {} };
  const flush = () => { while (pending.length) pending.shift()(); };
  class Nudger extends TodoNudger { constructor(deps) { super({ ...deps, scheduler }); } }
  const sent = [];
  const cards = [{ id: NEXT, title: 'Next card', assignee: 'grookey', status: 'todo' }];
  const { todoNudger } = liftMain(['function turnsHeld(', 'const todoNudger = new TodoNudger({'], ['todoNudger'], {
    ...h.scope, TodoNudger: Nudger,
    todoNudgeFacts: (id) => ({ eligible: true, hasMail: false, cards: openCards(id, cards) }),
    sendTodoNudge: (id) => { sent.push(id); return true; },
    reportIgnoredTodoNudge: () => {}, proposeCardClose: () => {}, recordCardCloseRefusal: () => {}
  });
  h.hold(true);
  todoNudger.noteHook('grookey', 'Stop'); flush();
  assert.deepEqual(sent, [], 'held: the Stop starts no next card');
  h.hold(false);
  todoNudger.cardsChanged();
  todoNudger.noteHook('grookey', 'Stop'); flush();
  assert.deepEqual(sent, ['grookey'], 'released: the same Stop nudges');
});

// ---- (c) pool starts, SDK wakes and the tests checkpoint ----------------

/** A queued pool card and one dormant worker that can take it: without the hold, main's pool pass claims it. */
function poolRig(t) {
  const h = heldScope(t);
  const { turnsHeld } = liftMain(['function turnsHeld('], ['turnsHeld'], h.scope);
  const s = { claims: [], logs: [] };
  const card = { id: NEXT, title: 'Next card', project: 'PokeCamp', status: 'todo', assignment: 'pool', kind: 'code' };
  const off = () => false;
  const scope = {
    ...h.scope, turnsHeld,
    hive: {
      root: () => '/hive', reclaimUnavailablePoolCards: () => {}, liftDirtyWaits: async () => {}, liftBranchHeldWaits: async () => {}, sweepBranchReleases: async () => {}, liftLowDiskWaits: async () => {}, settleStalePassedReviews: async () => {}, tasks: () => [card], inbox: () => [], wakingInbox: () => [], heldOff: () => false,
      registry: () => ({ godId: 'boss', agents: { grookey: { id: 'grookey', role: 'Senior Software Developer', dormant: true } } }),
      claimPoolTask: (c, assignee) => { s.claims.push(`${c.id}->${assignee}`); return true; },
      cloneRefusalHeld: off, appendLog: (r) => s.logs.push(r.kind)
    },
    readConfig: () => ({ poolAssignment: { workers: { grookey: { kinds: ['code'], projects: ['PokeCamp'] } } } }),
    poolStallWatch: new PoolStallWatch(), poolStallMail: new PoolStallMail(), poolStartWatch: new StartInFlightWatch(() => {}),
    tasksOf: (all) => all, queuedPoolCard, workerNeeds, batchConfig, workerOnlyWaitsOnLime, mailWakesAgent, poolWorkerOnHold, poolWorkerHoldWhy, publishPoolIdle: () => {}, poolQuotaReason: () => undefined, agySignedOut: () => false, spentReason: () => ({ code: 'quota' }),
    planPoolClaim, settlePoolPass, ...loadTs('src/main/poolAssignment.ts'), ...loadTs('src/shared/poolProjects.ts'), projectNames: () => undefined,
    poolWakeRetry: { prune: () => {}, isHeld: off },
    roster: { read: () => ({ agents: [], restorable: [{ id: 'grookey' }] }) },
    limitRosterAgents: () => ({ dormant: [{ id: 'grookey' }], live: [] }),
    exhaustedEngines: () => ({}), engineReadings: () => ({}), getEngineThresholds: () => ({}), readProjectFocus: () => null,
    allowQuit: false, closingTime: { isActive: off }, warnedBadWorkerNeeds: new Set(), isAgentSdkAgent: off,
    control: { snapshot: () => ({ paused: false, halted: false, autoDeliveryPaused: false }) },
    existsSync: off, join: path.join, agentSdkScheduler: { isRunning: off }, creditsLedger: { reserveRefusal: () => null },
    todoNudger: { isIdleForPool: off, promoteIdleForPool: off }, todoNudgeFacts: () => ({ canClose: false }),
    explicitWakeDispatches: new Map(), spawns: { active: () => [] }, toolCalls: { active: () => [] },
    pendingInstallRelaunch: new Set(), pendingCardCloses: new Set(), limitHeld: off, otherLiveSession: off,
    ptyToAgent: new Map(), livePtyIds: () => [], liveSessions: new Map(),
    breaker: { levelFor: () => 'healthy' }, wakeModeFor: () => 'normal',
    projectEntry: () => ({ ok: true }), jailRefusals: { held: off }, creditsOnlyEntry: () => null,
    agentWalk: () => [], currentStep: () => undefined, isLocalOnlyAgent: off, parseModelEntry: () => ({ ok: false }),
    pickAgentEntry: () => ({ entry: { provider: 'claude', model: 'm' }, quotaBlocked: false }),
    candidateFor: () => ({ blocked: false, engine: 'claude' }), isExhausted: off, exclusionFor: () => off, engineFor: () => 'claude',
    noteTasksChanged: () => {}, engineWindows: () => ({ claude: [] }), claudePacerVerdict: () => ({ hold: false }), claudePacerHeld: false,
    nextOpenCard: () => ({ ...card, assignee: 'grookey', claimId: 'claim-1' }), rosterIdsOf, isOpenAsk, poolWakeRefusal,
    notInPool: () => [], warnedNotInPool: new Set(), mergeOnlyOn: () => false, mailCampBoss: () => {}
  };
  const fns = liftMain(['function runPoolPass(', 'function poolWakeError('], ['runPoolPass', 'poolWakeError'], scope);
  return { ...h, s, scope, ...fns };
}

test('(c) main\'s pool pass claims no card under the hold, and claims it once the hold lifts', (t) => {
  const r = poolRig(t);
  r.hold(true);
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [], 'held: no pool start');
  r.hold(false);
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [`${NEXT}->grookey`], 'released: the same pass claims the card');
});

/** poolRig with the real picker, a queued card set to `engine` and a walk whose Claude entry has room. */
function setEngineRig(t, engine = 'antigravity/gemini-4-neon-medium') {
  const r = poolRig(t);
  const state = { down: false, refusal: null, sdk: false };
  const { pickAgentEntry } = loadTs('src/main/tierPick.ts');
  const { parseModelEntry, entryLabel } = loadTs('src/shared/modelEntry.ts');
  const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
  const sonnet = { provider: 'claude', model: 'claude-sonnet-5-6' };
  const [queued] = r.scope.hive.tasks();
  r.scope.hive.tasks = () => [{ ...queued, engine }];
  Object.assign(r.scope, {
    pickAgentEntry, parseModelEntry,
    agentWalk: () => resolveAgentWalk({ tiers: { top: [], strong: [], medium: [sonnet], light: [] }, agentTier: 'medium', nowMs: T0 }),
    candidateFor: (e) => ({ engine: e.provider === 'antigravity' ? 'agy' : 'claude', label: entryLabel(e), blocked: state.down && e.provider === 'antigravity' }),
    exclusionFor: () => (e) => (e.provider === 'antigravity' ? state.refusal : null),
    isAgentSdkAgent: () => state.sdk
  });
  return { ...r, state };
}

test('the pool leaves a card alone while its set engine is out or refused, and claims it once the engine is back', (t) => {
  const r = setEngineRig(t);
  r.state.down = true;
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [], 'engine out: Claude has room and is still not used');
  Object.assign(r.state, { down: false, refusal: 'agy is not installed' });
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [], 'engine refused for this worker');
  r.state.refusal = null;
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [`${NEXT}->grookey`]);
});

test('the pool gives no SDK worker a card set to an engine that is not Claude', (t) => {
  const r = setEngineRig(t);
  r.state.sdk = true;
  r.runPoolPass();
  assert.deepEqual(r.s.claims, []);
});

/** setEngineRig for an SDK worker, with main's own sdkCardEngineWait; `state.claudeOut` takes Claude out. */
function sdkEngineRig(t, engine) {
  const r = setEngineRig(t, engine);
  Object.assign(r.state, { sdk: true, claudeOut: false });
  const { cardEngineSkip } = loadTs('src/main/tierPick.ts');
  const { entryLabel } = loadTs('src/shared/modelEntry.ts');
  Object.assign(r.scope, {
    cardEngineSkip, entryLabel, isGodAgent: () => false, creditsOnlyEntry: () => null, workerTierForCurrent: () => 'medium',
    sessionCard: () => undefined, pinUsable: (_id, _god, e) => !(r.state.claudeOut && e.provider === 'claude')
  });
  const { sdkCardEngineWait } = liftMain(['function engineSetOnCard(', 'function dormantCardEngine(', 'function sdkCardEngineWait('], ['sdkCardEngineWait'], r.scope);
  r.scope.sdkCardEngineWait = sdkCardEngineWait;
  return r;
}

test('the pool gives an SDK worker no card whose Claude engine is out, and claims it once that engine is back', (t) => {
  const r = sdkEngineRig(t, 'claude/claude-opus-5-5');
  r.state.claudeOut = true;
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [], 'engine out');
  r.state.claudeOut = false;
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [`${NEXT}->grookey`]);
});

test('the pool still gives an SDK worker a card with no set engine while Claude is out', (t) => {
  const r = sdkEngineRig(t, undefined);
  r.scope.hive.tasks = ((tasks) => () => tasks().map(({ engine: _engine, ...card }) => card))(r.scope.hive.tasks);
  r.state.claudeOut = true;
  r.runPoolPass();
  assert.deepEqual(r.s.claims, [`${NEXT}->grookey`]);
});

test('the pool gives a credits-only worker a card whose set engine is out: the picker ignores that engine for it', (t) => {
  for (const [rig, engine] of [[setEngineRig, undefined], [sdkEngineRig, 'claude/claude-opus-5-5'], [sdkEngineRig, 'antigravity/gemini-4-neon-medium']]) {
    const r = rig(t, engine);
    Object.assign(r.state, { down: true, refusal: 'agy is not installed', claudeOut: true });
    r.scope.creditsOnlyEntry = () => ({ provider: 'claude', model: 'claude-sonnet-5-6' });
    r.runPoolPass();
    assert.deepEqual(r.s.claims, [`${NEXT}->grookey`], `${rig.name} ${engine}`);
  }
});

test('main starts no headless wake for a card whose set engine is out or is not Claude, and starts it once it can', async (t) => {
  const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
  const r = sdkEngineRig(t, undefined);
  const engineWait = liftOption('const agentSdkScheduler = new AgentSdkScheduler({', 'engineWait', r.scope);
  const card = { id: NEXT, assignee: 'grookey', status: 'todo', engine: 'claude/claude-opus-5-5' };
  const wakes = [];
  const logs = [];
  const failures = [];
  const s = new AgentSdkScheduler({
    enrolled: () => ['grookey'], cwdOf: () => '/wt', tasks: () => [card], inbox: () => [], prompt: () => 'p', now: () => T0,
    stateVersion: () => 'unchanged', engineWait, modelOf: () => 'claude-sonnet-5-6', pane: () => {}, log: (e) => logs.push(e),
    onRefused: (id) => failures.push(id),
    wake: async (req) => { wakes.push(req.cardId); return { ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false }; }
  });
  r.state.claudeOut = true;
  await s.tick();
  await s.tick();
  assert.deepEqual(wakes, [], 'the configured fallback model is not used');
  const waits = logs.filter((e) => e.kind === 'agent-sdk-engine-wait');
  assert.equal(waits.length, 1, 'one row per wait, not one per beat');
  assert.equal(waits[0].card, NEXT);
  assert.match(waits[0].reason, /claude\/claude-opus-5-5 is out or refused/);
  assert.deepEqual([failures, s.holdRemainingMs('grookey'), s.lastWakeFailure('grookey')], [[], 0, undefined], 'a wait is no failure');
  r.state.claudeOut = false;
  card.engine = 'antigravity/gemini-4-neon-medium';
  await s.tick();
  assert.deepEqual(wakes, [], 'a set engine the SDK cannot run is not swapped for Claude');
  card.engine = 'claude/claude-opus-5-5';
  await s.tick();
  assert.deepEqual(wakes, [NEXT], 'the engine is back: the wake starts though no card or mail changed');
});

test('(c) main\'s pooled wake is refused under the hold, and goes once it lifts', (t) => {
  const r = poolRig(t);
  const opts = { id: 'pty-new', poolClaimId: 'claim-1', hive: { id: 'grookey' } };
  r.hold(true);
  assert.match(r.poolWakeError(opts)?.reason ?? '', /restart is pending/, 'held: the wake is refused');
  r.hold(false);
  assert.equal(r.poolWakeError(opts), undefined, 'released: the same wake is ready');
});

test('(c) main\'s headless SDK wake is held under the hold, and not once it lifts', (t) => {
  const h = heldScope(t);
  const { turnsHeld } = liftMain(['function turnsHeld('], ['turnsHeld'], h.scope);
  const held = liftOption('const agentSdkScheduler = new AgentSdkScheduler({', 'held', {
    turnsHeld, closingTime: { isActive: () => false }, limitHeld: () => false,
    control: { snapshot: () => ({ paused: false, halted: false }) }, mergeOnlyHoldsAgent: () => false
  });
  h.hold(true);
  assert.equal(held('grookey'), true);
  h.hold(false);
  assert.equal(held('grookey'), false);
});

function checkpointRig(card = {}, over = {}) {
  const s = { held: true, order: [], ledger: [], told: [] };
  const cp = createTestsCheckpoint({
    agent: (id) => ({ id, name: 'Grookey', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: (id) => ({ id, assignee: 'grookey', ...card }),
    writeHandoff: async () => { s.order.push('handoff'); },
    settle: () => { s.order.push('settle'); },
    holdMail: () => { s.order.push('hold'); },
    releaseMail: () => { s.order.push('release'); },
    tell: (id, cardId, text) => { s.order.push('tell'); s.told.push(text); },
    holdsFix: async () => false,
    switcher: { freshRestart: async () => { s.order.push('fresh'); return { ok: true, state: 'switching' }; } },
    turnsHeld: () => s.held,
    ledger: (ev) => s.ledger.push(ev),
    ...over
  });
  return { s, cp };
}

test('(c) under the hold a testsReady starts no fresh session: the whole checkpoint waits', async () => {
  const { s, cp } = checkpointRig();
  const r = await cp.onSignal('grookey', 'c1', READY);
  assert.equal(r.fired, false);
  assert.deepEqual(s.order, [], 'no handoff, settle, held mail or fresh restart');
  assert.deepEqual(s.ledger.map((e) => [e.kind, e.phase, e.cardId]), [['tests-checkpoint', 'held', 'c1']]);
});

test('(c) under the hold the all-uncovered "continue" mail waits too: it would start a new turn', async () => {
  const { s, cp } = checkpointRig();
  await cp.onSignal('grookey', 'c1', { ...READY, uncovered: [{ step: 1, why: 'a recapture changes no code' }] });
  assert.deepEqual(s.order, []);
});

test('(c) under the hold a head that already holds the fix still settles: that starts no turn', async () => {
  const { s, cp } = checkpointRig({ result: 'Passed 3, Failed 0' }, { holdsFix: async () => true });
  const r = await cp.onSignal('grookey', 'c1', READY);
  assert.equal(r.fired, false);
  assert.deepEqual(s.order, ['settle', 'tell'], 'settled for review with the continue mail (a held inbox nudge, no turn), no fresh session');
  assert.deepEqual(s.ledger.map((e) => e.phase), ['fix-in-head']);
});

test('(c) the held checkpoint runs once the hold lifts without a restart', async () => {
  const { s, cp } = checkpointRig();
  await cp.onSignal('grookey', 'c1', READY);
  s.held = false;
  await cp.resumeHeld();
  assert.deepEqual(s.order, ['handoff', 'settle', 'hold', 'fresh']);
  await cp.resumeHeld();
  assert.deepEqual(s.order, ['handoff', 'settle', 'hold', 'fresh'], 'it runs once');
});

test('(c) main\'s checkpoint asks the shared check, and main replays it when the hold is released', (t) => {
  const h = heldScope(t);
  const { turnsHeld } = liftMain(['function turnsHeld('], ['turnsHeld'], h.scope);
  const asked = liftOption('const testsCheckpoint = createTestsCheckpoint({', 'turnsHeld', { turnsHeld });
  h.hold(true);
  assert.equal(asked(), true);
  h.hold(false);
  assert.equal(asked(), false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turns-held-main-'));
  t.after(() => rmTree(root));
  const replayed = [];
  const { restartPending } = liftMain(['const restartPending = new RestartPending({'], ['restartPending'], {
    RestartPending, hive: { root: () => root, appendLog: () => {}, registry: () => ({}) },
    replayHeldStarts: () => replayed.push('starts'), todoNudger: { cardsChanged: () => replayed.push('nudger') },
    testsCheckpoint: { resumeHeld: async () => { replayed.push('checkpoint'); } },
    mailCampBoss: () => {}, fileCampFailureCard: () => {}, sendRestartPending: () => {},
    shutdownCampNow: () => ({ ok: true }), restartCampNow: () => ({ ok: true }),
    shutdownGate: { releasePending: () => {} }, campShutdown: null
  });
  restartPending.set('lime', [], busy('bulbasaur'), 'shutdown');
  assert.deepEqual(replayed, []);
  restartPending.cancel('lime');
  assert.deepEqual(replayed, ['starts', 'nudger', 'checkpoint'], 'a lifted hold replays the held checkpoint');
});

// ---- 3. an idle agent is drained ----------------------------------------

test('3: a worker that goes idle under the hold is drained, and the shutdown fires once the rest finish', (t) => {
  const { sw, fired } = switchFor(t);
  const tasks = [
    { id: 'c-b', status: 'doing', assignee: 'bulbasaur' },
    { id: 'c-c', status: 'doing', assignee: 'charmander' },
    { id: 'task-2395', status: 'doing', assignee: 'grookey' },
    { id: NEXT, status: 'todo', assignee: 'grookey' }
  ];
  const work = (idle) => floorWork({
    live: ['bulbasaur', 'charmander', 'grookey'].map((agentId) => ({ agentId, idle: idle.includes(agentId), quietMs: 5_000, outputQuietMs: 1_000 })),
    bossId: 'boss', tasks, agents: {}, inToolCall: [], maintenance: []
  });
  sw.set('lime', tasks, work([]), 'shutdown');
  assert.deepEqual(sw.state().working.map((w) => w.agentId), ['bulbasaur', 'charmander', 'grookey']);
  // Grookey's testsReady turn ends (Stop): at rest, it no longer holds the floor, though it has a doing and a todo card.
  const one = work(['grookey']);
  assert.deepEqual(one.parked, [], 'an agent at rest is not killed for the hold');
  assert.equal(sw.check(one), false);
  assert.deepEqual(sw.state().working.map((w) => w.agentId), ['bulbasaur', 'charmander'], 'the mid-turn workers finish their turns');
  assert.deepEqual(fired, []);
  assert.equal(sw.check(work(['grookey', 'bulbasaur', 'charmander'])), true);
  assert.deepEqual(fired, ['shutdown']);
});

/** The pool pass with its Boss mail collected. */
function mailedRig(t, engine) {
  const r = setEngineRig(t, engine);
  const mails = [];
  r.scope.mailCampBoss = (_subject, body) => mails.push(body);
  return { ...r, mails };
}

test('a set engine every fitting worker is refused reaches the Boss; one that is only out does not', (t) => {
  const r = mailedRig(t);
  r.state.down = true;
  r.runPoolPass();
  assert.deepEqual(r.mails, []);
  Object.assign(r.state, { down: false, refusal: 'agy is not installed' });
  r.runPoolPass();
  assert.match(r.mails[0], /set to engine antigravity\/gemini-4-neon-medium, which no worker that fits them may run/);
});

test('a card only a keep-running or rosterless worker fits reaches the Boss', (t) => {
  for (const rows of [[{ id: 'grookey', keepRunning: true }], [{ id: 'someone-else' }]]) {
    const r = mailedRig(t);
    Object.assign(r.scope, { roster: { read: () => ({ agents: [], restorable: rows }) }, limitRosterAgents: () => ({ dormant: rows, live: [] }) });
    r.runPoolPass();
    assert.match(r.mails[0], /only pinned, keep-running or rosterless workers can take/);
  }
});

test('a card every fitting worker refused to start reaches the Boss', (t) => {
  const r = mailedRig(t);
  r.scope.jailRefusals = { held: () => true };
  r.runPoolPass();
  assert.match(r.mails[0], /every worker that fits them has refused to start/);
});
