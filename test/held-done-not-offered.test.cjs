'use strict';

// camp-close-restart-while-done-held: a done waiting in its worker's outbox for the checks means the work is
// finished. Camp names, starts and pools every other card as usual, but not that one, and proposes no close for it.
// On 12-24 11:42 CST a worker was restarted on task-20261224053211-795 while its done sat at git-read-pending.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { indexSource } = require('../test-support/main-source.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { TodoNudger, withHeld } = loadTs('src/main/todoNudge.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { campHeldCardIds } = loadTs('src/main/quotaWatch.ts');
const { tasksOf, rosterIdsOf, mailWakesAgent, startPromptText, startTaskOf, ownedStartCards } = loadTs('src/shared/dormantWake.ts');
const { cardStartRefusal } = loadTs('src/main/todoNudge.ts');
const { campToolEngine } = loadTs('src/shared/campToolCall.ts');
const { mergeOnlyHoldsWake } = loadTs('src/shared/mergeOnly.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');
const { batchConfig } = loadTs('src/shared/smallLane.ts');
const { workerNeeds } = loadTs('src/shared/cardNeeds.ts');
const { isOpenAsk } = loadTs('src/shared/taskLedger.ts');
const { poolWakeRefusal, releasableClaimCards, poolClaimReleasePatch } = loadTs('src/main/poolWakeRetry.ts');
const { writeProjectSwitches } = loadTs('src/main/projectSwitches.ts');

const card = (id, extra = {}) => ({
  id, title: id, status: 'todo', assignee: 'w1', dependsOn: [], priority: 'medium', project: 'PokeCamp', kind: 'code',
  createdAt: id === 'x' ? '2026-12-24T01:00:00Z' : '2026-12-24T02:00:00Z', brief: 'did it', notes: '', ...extra
});
const pooled = (id, extra = {}) => card(id, { assignment: 'pool', claimId: 'c-' + id, claimedAt: '2026-12-24T01:00:00Z', ...extra });

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-done-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks(tasks);
  const outbox = path.join(hive.agentDir('w1'), 'outbox');
  const file = path.join(outbox, '1798134088268-000002-done-x.json');
  const holdDone = () => {
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', cardId: 'x', subject: 'x', body: 'finished' }));
    // Its typecheck is still running, so a drain of the outbox (the pool pass runs one) leaves the file there.
    hive.typecheckWaits.set(file, { worktree: home, head: 'h' });
    hive.doneTypechecks.isPending = () => true;
  };
  // What a refusal does to the file (workerTools: a receipt, then a rename away from .json).
  const refuseDone = () => fs.renameSync(file, file + '.refused');
  return { hive, home, holdDone, refuseDone };
}

const ids = (cards) => cards.map((c) => c.id);

/** A live worker session over the real ledger, facts split as todoNudgeFacts splits them. */
function session(hive, extra = {}) {
  const jobs = new Map();
  let seq = 0;
  const closes = [];
  const nudges = [];
  const nudger = new TodoNudger({
    facts: (id) => ({
      eligible: true, hasMail: false, canClose: true, memoryUpdated: true, finishedCards: [],
      ...hive.offerCards(id, openCards(id, hive.tasks().tasks)), ...extra
    }),
    close: (_id, cards) => { closes.push(ids(cards)); return true; },
    nudge: (_id, cards) => { nudges.push(ids(cards)); return true; },
    ignored: () => {},
    scheduler: { set: (fn) => { jobs.set(++seq, fn); return seq; }, clear: (h) => { jobs.delete(h); } }
  });
  /** Run the jobs pending now, not the ones they schedule. */
  const tick = () => { const due = [...jobs.entries()]; for (const [h, fn] of due) { if (jobs.delete(h)) fn(); } };
  const stop = () => { nudger.noteHook('w1', 'Stop'); tick(); };
  return { nudger, closes, nudges, stop, tick };
}

/** The 11:42 shape: the session worked x, x went back to todo, the worker sent its done and stopped. */
function workedThenTodo(hive, s) {
  s.nudger.begin('w1', ['x'], ['x']);
}

test('no card-close and no nudge for a card whose done is held', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x')]);
  holdDone();
  const s = session(hive);
  workedThenTodo(hive, s);
  s.stop();
  assert.deepEqual(s.closes, []);
  assert.deepEqual(s.nudges, []);
});

test('a session that never began is not closed or nudged for the held card either', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x')]);
  holdDone();
  const s = session(hive);
  s.stop();
  assert.deepEqual(s.closes, []);
  assert.deepEqual(s.nudges, []);
});

test('other cards are still offered while a done is held', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x'), card('y')]);
  holdDone();
  const s = session(hive);
  workedThenTodo(hive, s);
  s.stop();
  assert.deepEqual(s.closes, [['y']]);
  assert.equal(hive.sessionCard('w1')?.id, 'y', 'the start prompt and the model pick name the other card');
  assert.equal(hive.launchCard('w1')?.id, 'y');
});

test('a held card still in doing keeps its session: nothing closes it for the next card', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x', { status: 'doing' }), card('y')]);
  holdDone();
  const s = session(hive);
  s.nudger.begin('w1', ['x'], ['x']);
  s.stop();
  assert.deepEqual(s.closes, []);
  assert.deepEqual(s.nudges, []);
});

/** The real hive:modelCheck handler, for a live session on a model its list does not allow. */
function modelCheck(facts) {
  const source = indexSource();
  const start = source.indexOf("ipcMain.handle('hive:modelCheck',");
  const snippet = source.slice(start, source.indexOf('\n});', start) + 4);
  let handler;
  const kills = [];
  const ctx = {
    ipcMain: { handle: (_name, fn) => { handler = fn; } },
    isDesktopSender: () => false, agentLiveModel: () => 'off-list', liveSessions: new Map([['w1', { provider: 'claude' }]]),
    limitRosterAgents: () => ({ live: [{ id: 'w1' }] }), readConfig: () => ({}), parseModelTiers: () => ({}),
    TIERS: [], cleanModelList: (models) => models.filter(Boolean), liveModelAllowed: () => false, entryLabel: String,
    lastModelClose: new Map(), MODEL_CLOSE_COOLDOWN_MS: 0, todoNudgeFacts: () => facts, withHeld,
    ptyForAgent: () => 'pty', ptyManager: { kill: (id) => kills.push(id) }, teardownPty: () => {},
    hive: { appendLog: () => {} }, console: { log: () => {} }
  };
  vm.createContext(ctx);
  vm.runInContext(ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  return { closed: handler({ sender: {} }, 'w1').closed, kills };
}

test('a model check keeps the session whose doing card has a held done', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x', { status: 'doing' })]);
  const facts = () => ({ eligible: true, canClose: true, ...hive.offerCards('w1', openCards('w1', hive.tasks().tasks)) });
  holdDone();
  assert.deepEqual(ids(facts().heldCards), ['x']);
  assert.deepEqual(modelCheck(facts()), { closed: false, kills: [] });
});

test('a model check still closes a session whose held card is not in doing', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x')]);
  holdDone();
  const facts = { eligible: true, canClose: true, ...hive.offerCards('w1', openCards('w1', hive.tasks().tasks)) };
  assert.deepEqual(modelCheck(facts), { closed: true, kills: ['pty'] });
});

test('a refused done makes the card startable again at the next check, with no restart', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [card('x')]);
  holdDone();
  const s = session(hive);
  workedThenTodo(hive, s);
  s.stop();
  assert.equal(hive.sessionCard('w1'), undefined);
  refuseDone();
  s.tick();
  assert.deepEqual(s.closes, [['x']]);
  assert.equal(hive.sessionCard('w1')?.id, 'x');
});

test('a Camp restart while the done is held keeps the card held', async (t) => {
  const { home, holdDone } = await floor(t, [card('x')]);
  holdDone();
  const restarted = new HiveManager(() => home);
  const s = session(restarted);
  s.stop();
  assert.deepEqual(s.closes, []);
  assert.deepEqual(s.nudges, []);
  assert.equal(restarted.sessionCard('w1'), undefined);
});

test('a dormant worker is not woken for held work alone, and is woken for mail or other work', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [card('x')]);
  const inbox = path.join(hive.agentDir('w1'), 'inbox');
  const tasks = () => hive.tasks().tasks;
  const own = (rows = tasks()) => hive.ownWorkReason('w1', rows, hive.inbox('w1'));
  assert.deepEqual(own().taskIds, ['x'], 'no done sent');
  holdDone();
  assert.equal(own(), null);
  assert.deepEqual(own([...tasks(), card('y')]).taskIds, ['y'], 'another card');
  fs.mkdirSync(inbox, { recursive: true });
  const mail = path.join(inbox, 'm1.json');
  fs.writeFileSync(mail, JSON.stringify({ id: 'm1', from: 'god-1', to: 'w1', act: 'request', subject: 'hi', body: 'hi' }));
  assert.deepEqual(own().messageIds, ['m1'], 'mail');
  fs.rmSync(mail);
  refuseDone();
  assert.deepEqual(own().taskIds, ['x']);
});

test('a session starting does not move the held card to doing', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [card('x'), card('y')]);
  holdDone();
  assert.equal(hive.startedSessionOn('w1'), 'y');
  assert.equal(hive.startedSessionOn('w1', 'x'), null);
  assert.equal(hive.tasks().tasks[0].status, 'todo');
  refuseDone();
  assert.equal(hive.startedSessionOn('w1', 'x'), 'x');
});

test('the pool does not take back a todo card whose done is held', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [pooled('x')]);
  hive.setAgentOff((id) => id === 'w1');
  hive.drainOutboxes = () => 0;
  holdDone();
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
  assert.equal(hive.tasks().tasks[0].assignee, 'w1');
  refuseDone();
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), ['x']);
});

test('the stall ladder treats a held done as Camp\'s wait', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x', { status: 'doing' }), card('y')]);
  holdDone();
  assert.deepEqual([...campHeldCardIds('w1', hive.tasks().tasks, hive, false)], ['x']);
});

test('the outbox check reads the file name finish_card writes for an id with other characters', async (t) => {
  const { hive } = await floor(t, [card('v1.2')]);
  const outbox = path.join(hive.agentDir('w1'), 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, '1798134088268-000002-done-v1_2.json'), '{}');
  assert.deepEqual(ids(hive.offerCards('w1', [card('v1.2')]).cards), []);
});

// Camp principles, 7: a new place that offers cards cannot skip the check by accident. Every openCards,
// sessionCards and ownedStartCards call in the main process either goes through offerCards or is counted here with why it must see
// held cards too.
const RAW = {
  'hiveContext.ts': 1, // at-rest check of a live session's own card
  'mainPool.ts': 4, // the card gate's worked-set (2), the shutdown hold, which ignores cards
  'mainSpawn.ts': 1, // spawn admission: whether a restart holds this start
  'mainNudges.ts': 1, // ignored-nudge count key
  'mainEngine.ts': 1, // stall ladder: campHeld carries the held cards
  'poolAssignment.ts': 1 // whether the worker is busy: filtered by the finished check beside it
};

test('every card offer in the main process goes through offerCards', () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  const found = {};
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join('\n');
    const calls = [...src.matchAll(/\b(?:openCards|sessionCards|sessionCardOf|ownedStartCards)(?:<[^>]*>)?\(/g)]
      .filter((m) => !/offerCards\([^;]*$/.test(src.slice(src.lastIndexOf('\n', m.index) + 1, m.index)) && !/(function |\.)$/.test(src.slice(Math.max(0, m.index - 9), m.index)) && !/^\w+(<[^>]*>)?\(\.\.\./.test(src.slice(m.index)));
    if (calls.length) found[name] = calls.length;
  }
  assert.deepEqual(found, Object.fromEntries(Object.entries(RAW).filter(([, n]) => n)));
});

/** A top-level main function, as the source has it. */
const liftFn = (source, name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `main has function ${name}`);
  return source.slice(start, source.indexOf('\n}', start) + 2);
};
const run = (code, ctx) => {
  vm.createContext(ctx);
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  return ctx;
};

/** The real wakeModeFor, nextOpenCard, poolClaimOf and poolWakeError over a real hive, nothing else holding w1. */
function pooledWake(hive) {
  const source = indexSource();
  const off = () => false;
  return run(['wakeModeFor', 'nextOpenCard', 'poolClaimOf', 'poolWakeError'].map((n) => liftFn(source, n)).join('\n'), {
    hive, openCards, tasksOf, isOpenAsk, poolWakeRefusal, wakeModeTasks: () => hive.tasks().tasks,
    closingTime: { wakeMode: () => 'normal', isActive: off }, turnsHeld: off, mergeOnlyOn: off, limitHeld: off,
    crashTracker: { held: off }, jailRefusals: { held: off }, todoNudger: { holdMail: off }, forCardOf: () => undefined,
    control: { snapshot: () => ({}) }, roster: { read: () => ({}) }, rosterIdsOf: () => ['w1'],
    otherLiveSession: off, ptyToAgent: new Map(), livePtyIds: () => new Set(), breaker: { levelFor: () => 'healthy' }
  });
}

test('the pooled wake for another card is not refused over a held one that sorts first', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [pooled('x'), pooled('y')]);
  const wake = pooledWake(hive);
  const check = (claim) => wake.poolWakeError({ id: 'pty', hive: { id: 'w1' }, poolClaimId: claim });
  holdDone();
  assert.equal(wake.poolClaimOf('w1'), 'c-y', 'the window is told to send the offered card\'s claim');
  assert.equal(check('c-y'), undefined);
  refuseDone();
  assert.equal(wake.poolClaimOf('w1'), 'c-x');
  assert.equal(check('c-x'), undefined);
});

test('the window takes its wake claim from main, which can see the outbox', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'src', 'hooks', 'useHive.ts'), 'utf8');
  assert.match(src, /window\.cth\.hivePoolClaim\(a\.id\)/);
  assert.doesNotMatch(src, /openCards\(/);
  assert.match(indexSource(), /ipcMain\.handle\('hive:poolClaim'[^\n]*poolClaimOf\(id\)/);
});

// ---- the wake: a held done says nothing about whether the worker is free -------------------------------

const off = () => false;
/** main's own wake and pool-pass functions over a real hive; only what is outside the ledger and outbox is stubbed. */
function wakeRig(hive, { mergeOnly = false, live = false } = {}) {
  if (!live) hive.setDormancy({ dormant: ['w1'], archived: [] }, { caller: 'test', reason: 'asleep until work' });
  const source = indexSource();
  const names = ['turnsHeld', 'wakeModeFor', 'dormantWakeModeFor', 'nextOpenCard', 'poolClaimOf', 'poolWakeError', 'runPoolPass'];
  const fns = names.filter((n) => source.includes(`function ${n}(`));
  const agents = live ? { dormant: [], live: [{ id: 'w1' }] } : { dormant: [{ id: 'w1' }], live: [] };
  const scope = {
    hive, openCards, tasksOf, isOpenAsk, rosterIdsOf, poolWakeRefusal, mailWakesAgent, mergeOnlyHoldsWake,
    ...loadTs('src/main/poolAssignment.ts'), ...loadTs('src/main/poolWakeRetry.ts'),
    queuedPoolCard, workerNeeds, batchConfig, ...loadTs('src/shared/poolProjects.ts'), projectNames: () => undefined,
    wakeModeTasks: () => hive.tasks().tasks,
    closingTime: { wakeMode: () => 'normal', isActive: off }, restartPending: { state: () => null }, newTurnHeld: off,
    holdsDormantWake: off, mergeOnlyOn: () => mergeOnly, limitHeld: off, ptyForAgent: () => undefined,
    crashTracker: { held: off }, jailRefusals: { held: off }, todoNudger: { holdMail: off, isIdleForPool: () => live, promoteIdleForPool: off },
    forCardOf: () => undefined, todoNudgeFacts: () => ({ canClose: live }),
    control: { snapshot: () => ({}) }, roster: { read: () => ({ agents: [], restorable: [{ id: 'w1' }] }) },
    limitRosterAgents: () => agents,
    readConfig: () => ({ poolAssignment: { workers: { w1: { kinds: ['code'], projects: ['PokeCamp'] } } } }),
    poolStallWatch: new (loadTs('src/main/poolAssignment.ts').PoolStallWatch)(),
    poolStallMail: new (loadTs('src/main/poolAssignment.ts').PoolStallMail)(),
    poolStartWatch: new (loadTs('src/main/poolAssignment.ts').StartInFlightWatch)(() => {}),
    poolWakeRetry: { prune: () => {}, isHeld: off },
    exhaustedEngines: () => ({}), engineReadings: () => ({}), getEngineThresholds: () => ({}), readProjectFocus: () => null,
    allowQuit: false, warnedBadWorkerNeeds: new Set(), warnedNotInPool: new Set(), notInPool: () => [], isAgentSdkAgent: off,
    existsSync: off, join: path.join, agentSdkScheduler: { isRunning: off }, creditsLedger: { reserveRefusal: () => null },
    explicitWakeDispatches: new Map(), spawns: { active: () => [] }, toolCalls: { active: () => [] },
    pendingInstallRelaunch: new Set(), pendingCardCloses: new Set(), otherLiveSession: off, ptyToAgent: new Map(),
    livePtyIds: () => [], liveSessions: new Map(), breaker: { levelFor: () => 'healthy' },
    projectEntry: () => ({ ok: true }), creditsOnlyEntry: () => null, agentWalk: () => [], currentStep: () => undefined,
    isLocalOnlyAgent: off, parseModelEntry: () => ({ ok: false }),
    pickAgentEntry: () => ({ entry: { provider: 'claude', model: 'm' }, quotaBlocked: false }),
    candidateFor: () => ({ blocked: false, engine: 'claude' }), isExhausted: off, exclusionFor: () => off, engineFor: () => 'claude',
    engineWindows: () => ({ claude: [] }), claudePacerVerdict: () => ({ hold: false }), claudePacerHeld: false,
    noteTasksChanged: () => {}, publishPoolIdle: () => {}, poolQuotaReason: () => undefined, agySignedOut: off,
    spentReason: () => ({ code: 'quota' }), mailCampBoss: () => {}, console: { warn: () => {}, error: () => {}, log: () => {} }
  };
  return run(fns.map((n) => liftFn(source, n)).join('\n'), scope);
}

const poolY = () => card('y', { assignment: 'pool', assignee: '' });
const byId = (hive, id) => hive.tasks().tasks.find((c) => c.id === id);
const sendMail = (hive) => {
  const inbox = path.join(hive.agentDir('w1'), 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'm1.json'), JSON.stringify({ id: 'm1', from: 'god-1', to: 'w1', act: 'request', subject: 'hi', body: 'hi' }));
};

test('one pool pass gives a worker whose only card has a held done another card, and its wake starts on that card', async (t) => {
  const { hive, holdDone } = await floor(t, [pooled('x', { status: 'doing' }), poolY()]);
  holdDone();
  const wake = wakeRig(hive);
  wake.runPoolPass();
  const y = byId(hive, 'y');
  assert.equal(y.assignee, 'w1');
  assert.equal(wake.dormantWakeModeFor('w1'), 'normal');
  assert.equal(wake.poolClaimOf('w1'), y.claimId);
  assert.equal(wake.poolWakeError({ id: 'pty', hive: { id: 'w1' }, poolClaimId: y.claimId }), undefined);
  assert.equal(hive.startedSessionOn('w1'), 'y');
  assert.equal(byId(hive, 'x').assignee, 'w1');
});

test('with no other card the held worker stays free but is not woken for it; mail wakes it', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [pooled('x', { status: 'doing' })]);
  holdDone();
  const wake = wakeRig(hive);
  assert.equal(wake.wakeModeFor('w1'), 'normal');
  assert.equal(wake.dormantWakeModeFor('w1'), 'skip');
  sendMail(hive);
  assert.equal(wake.dormantWakeModeFor('w1'), 'normal');
  fs.rmSync(path.join(hive.agentDir('w1'), 'inbox', 'm1.json'));
  refuseDone();
  assert.equal(wake.dormantWakeModeFor('w1'), 'normal');
});

// Boss ruling 12-24 13:26 CST: a live session cannot start another card while its own is in doing
// (todoNudge.startingNew), so a held done frees only a worker with no live session.
async function liveFloor(t, tasks) {
  const rig = await floor(t, tasks);
  rig.hive.setLiveAgentSource(() => ['w1']);
  rig.hive.drainOutboxes = () => 0;
  rig.holdDone();
  return rig;
}

test('a live worker whose doing card has a held done is claimed no other card until the done resolves', async (t) => {
  const { hive, refuseDone: leaveOutbox } = await liveFloor(t, [pooled('x', { status: 'doing' }), poolY()]);
  const pass = wakeRig(hive, { live: true });
  pass.runPoolPass();
  assert.equal(byId(hive, 'y').assignee, '');
  // Accepted: the done leaves the outbox and the card waits on the Boss.
  leaveOutbox();
  hive.writeTasks([pooled('x', { review: { state: 'open' } }), byId(hive, 'y')]);
  pass.runPoolPass();
  assert.equal(byId(hive, 'y').assignee, 'w1');
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
});

test('the reclaim takes a card back from a live worker whose doing card has a held done', async (t) => {
  const { hive } = await liveFloor(t, [pooled('x', { status: 'doing' }), pooled('y')]);
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), ['y']);
  assert.equal(byId(hive, 'x').assignee, 'w1');
});

test('a held done on a live worker\'s doing card does not count as only waiting on Lime', () => {
  const asking = card('w', { status: 'doing', humanQA: [{ q: 'Pick A or B?', askedAt: '2026-12-24T01:00:00Z' }] });
  const { workerOnlyWaitsOnLime } = loadTs('src/main/poolAssignment.ts');
  assert.equal(workerOnlyWaitsOnLime('w1', [asking, card('x', { status: 'doing' })], () => true), false);
});

test('under merge-only a held done does not hold its worker off the pool', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x')]);
  const wake = wakeRig(hive, { mergeOnly: true });
  assert.equal(wake.wakeModeFor('w1'), 'skip', 'fresh work waits under merge-only');
  holdDone();
  assert.equal(wake.wakeModeFor('w1'), 'normal');
});

test('the headless scheduler wakes no worker for a held card', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x')]);
  const woken = [];
  const scheduler = new AgentSdkScheduler({
    enrolled: () => ['w1'], cwdOf: () => '/fake', tasks: () => hive.tasks().tasks, inbox: () => [],
    prompt: () => 'p', pane: () => {}, log: () => {}, doneHeld: (a, c) => hive.doneHeld(a, c),
    wake: async (req) => { woken.push(req); return { ok: true, exit: 'done', text: '', turns: 1, costUsd: 0, resumed: false, dormant: false }; }
  });
  holdDone();
  assert.deepEqual(await scheduler.tick(), []);
  hive.writeTasks([...hive.tasks().tasks, card('y')]);
  assert.deepEqual(await scheduler.tick(), ['w1']);
  assert.equal(woken.length, 1);
});

/** main's card patch gate, with a session that may not start the named card. */
function patchGate(hive) {
  const source = indexSource();
  const start = source.indexOf('hive.setCardPatchGate(');
  assert.ok(start >= 0, 'main gates card patches');
  let gate;
  run(source.slice(start, source.indexOf('\n});', start) + 4), {
    hive: { setCardPatchGate: (fn) => { gate = fn; }, appendLog: () => {}, offerCards: hive.offerCards.bind(hive), heldOff: hive.heldOff.bind(hive), agentProvider: hive.agentProvider.bind(hive) },
    openCards, tasksOf, cardStartRefusal, campToolEngine, mergeOnlyOn: off, restartPendingRefusal: () => null, restartPending: { state: () => null },
    todoNudgeFacts: () => ({ eligible: true, canClose: true }), todoNudger: { mayWork: off }
  });
  return (sender, cardId) => gate(sender, cardId, { status: 'doing' }, hive.tasks());
}

test('the refusal to start a card does not tell the worker to finish a card whose done is held', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x', { status: 'doing' }), card('y')]);
  const gate = patchGate(hive);
  assert.match(gate('w1', 'y'), /you hold cards in doing: `x`/);
  holdDone();
  assert.doesNotMatch(gate('w1', 'y'), /you hold cards in doing/);
});

test('a lost send is not reported for a card whose done is held', async (t) => {
  const { hive, holdDone } = await floor(t, [card('x', { status: 'doing' })]);
  const { LostSendWatch } = loadTs('src/main/lostSend.ts');
  const lostSends = new LostSendWatch();
  lostSends.note('w1', 'echo > outbox/a.json', 1);
  const ctx = run(liftFn(indexSource(), 'lostSendFact'), { hive, openCards, hookServer: { lostSends } });
  assert.match(ctx.lostSendFact('w1', hive.tasks().tasks).lostSend, /LOST SEND/);
  holdDone();
  assert.equal(ctx.lostSendFact('w1', hive.tasks().tasks).lostSend, undefined);
});

test('the window asks main which dormant workers to wake, since it cannot see the outbox', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'src', 'hooks', 'useHive.ts'), 'utf8');
  const dormant = src.slice(src.indexOf('const dormant = useStore'), src.indexOf("console.log('[dormant] waking'"));
  assert.match(dormant, /window\.cth\.hiveDormantWakeModes\(/);
  assert.match(indexSource(), /ipcMain\.handle\('hive:dormantWakeModes'[^\n]*dormantWakeModeFor\(/);
});

// A new wake decision in the main process cannot read the raw reason by accident: every dormantWakeReason call
// passes the held check, or is counted here with why it must see held cards.
const RAW_WAKE = {
  'agentSdkScheduler.ts': 1, // pickAgentSdkWake: maps work to a wake kind, decides no wake
  'hivePrompts.ts': 1, // start prompt: offerCards filters its cards on the next line
  'quotaWatch.ts': 1 // no-progress watch: campHeld carries the held cards
};

test('every wake decision in the main process skips held cards', () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  const found = {};
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const sf = ts.createSourceFile(name, fs.readFileSync(path.join(dir, name), 'utf8'), ts.ScriptTarget.Latest, true);
    (function walk(n) {
      if (ts.isCallExpression(n) && n.expression.getText(sf) === 'dormantWakeReason' && n.arguments.length < 4) found[name] = (found[name] ?? 0) + 1;
      ts.forEachChild(n, walk);
    })(sf);
  }
  assert.deepEqual(found, RAW_WAKE);
});

/** The real stateVersion option main gives the SDK scheduler. */
function sdkStateVersion(hive) {
  const source = indexSource();
  const start = source.indexOf('stateVersion: (boss) =>');
  assert.ok(start >= 0, 'main gives the SDK scheduler a stateVersion');
  return run(`var option = { ${source.slice(start, source.indexOf('workScope:', start))} };`, {
    hive, join: path.join, statSync: fs.statSync, readConfig: () => ({ agentSdkAgents: ['w1'] })
  }).option.stateVersion;
}

/** Date the outbox back, so the next change to it moves its mtime however fast the test runs. */
const ageOutbox = (hive) => fs.utimesSync(path.join(hive.agentDir('w1'), 'outbox'), new Date(0), new Date(0));

/** The headless scheduler over the real ledger, outbox and stateVersion. `during` runs inside each wake;
 *  a second rig on the same `store` is Camp after a restart. */
function sdkRig(hive, { during = () => {}, store = new Map() } = {}) {
  const logs = [];
  const picks = [];
  const scheduler = new AgentSdkScheduler({
    enrolled: () => ['w1'], cwdOf: () => '/fake', tasks: () => hive.tasks().tasks, inbox: () => [],
    prompt: (_id, pick) => { picks.push(pick.taskIds); return 'p'; }, pane: () => {}, log: (e) => logs.push(e),
    doneHeld: (a, c) => hive.doneHeld(a, c), stateVersion: sdkStateVersion(hive),
    loadCompletedWork: (id, scope) => store.get(scope + id),
    saveCompletedWork: (id, value, scope) => store.set(scope + id, JSON.parse(JSON.stringify(value))),
    wake: async () => { during(); return { ok: true, exit: 'done', text: '', turns: 1, costUsd: 0, resumed: false, dormant: false }; }
  });
  return { tick: () => scheduler.tick(), logs, picks, store };
}

test('a headless worker is woken for its card at once when the done it sent leaves the outbox', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [card('x')]);
  const rig = sdkRig(hive, { during: holdDone });
  assert.deepEqual(await rig.tick(), ['w1']);
  assert.deepEqual(rig.logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete'), [], 'a held done is not an unfinished wake');
  ageOutbox(hive);
  assert.deepEqual(await rig.tick(), [], 'the done is held');
  assert.deepEqual(await rig.tick(), [], 'still held');
  refuseDone();
  assert.deepEqual(await rig.tick(), ['w1'], 'no wait for the retry interval');
  assert.deepEqual(rig.picks, [['x'], ['x']]);
});

test('a done that leaves the outbox before the next beat, or while Camp is down, frees its card too', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [card('x')]);
  const first = sdkRig(hive, { during: holdDone });
  await first.tick();
  refuseDone();
  const restarted = sdkRig(hive, { store: first.store });
  assert.deepEqual(await restarted.tick(), ['w1']);
});

test('a done sent after the wake that left its card unfinished clears that wake\'s retry wait', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [card('x')]);
  const rig = sdkRig(hive);
  await rig.tick();
  assert.deepEqual(await rig.tick(), [], 'the unfinished card waits out its retry interval');
  holdDone();
  ageOutbox(hive);
  assert.deepEqual(await rig.tick(), [], 'the done is held');
  refuseDone();
  const restarted = sdkRig(hive, { store: rig.store });
  assert.deepEqual(await restarted.tick(), ['w1'], 'the cleared wait survives a restart');
});

/** The real prompt option main gives the SDK scheduler. */
function sdkPrompt(hive) {
  const source = indexSource();
  const start = source.indexOf('prompt: (id, pick, { tasks, messages, retry }) =>');
  assert.ok(start >= 0, 'main gives the SDK scheduler a prompt');
  return run(`var option = { ${source.slice(start, source.indexOf('wake: (req) =>', start))} };`, {
    hive, join: path.join, campToolEngine, tasksOf, startPromptText, startTaskOf, ownedStartCards
  }).option.prompt;
}

test('a headless wake for mail does not tell the worker to start the held card', async (t) => {
  const { hive, holdDone, refuseDone } = await floor(t, [card('x')]);
  const prompt = sdkPrompt(hive);
  const mailWake = () => prompt('w1', { kind: 'mail', taskIds: [] }, { tasks: [], messages: [{ id: 'm1', from: 'god-1', subject: 'hi' }], retry: [] });
  assert.match(mailWake(), /Start with `x`/, 'no done sent');
  holdDone();
  assert.match(mailWake(), /m1/);
  assert.doesNotMatch(mailWake(), /Start with|`x`/);
  hive.writeTasks([...hive.tasks().tasks, card('y')]);
  assert.match(mailWake(), /Start with `y`/, 'another card is still offered');
  refuseDone();
  assert.match(mailWake(), /Start with `x`/);
});

/** The real releaseClaim option of main's PoolWakeRetry. */
function releaseClaim(hive) {
  const source = indexSource();
  const start = source.indexOf('releaseClaim: (agentId, claimId) =>');
  assert.ok(start >= 0, 'main gives PoolWakeRetry a releaseClaim');
  const ctx = run(`var option = { ${source.slice(start, source.indexOf('sdkSessionLive:', start))} };`, {
    hive, tasksOf, releasableClaimCards, poolClaimReleasePatch
  });
  return ctx.option.releaseClaim;
}

test('releasing a refused claim leaves a held card where it is', async (t) => {
  const shared = (id) => pooled(id, { claimId: 'claim-1' });
  const { hive, holdDone } = await floor(t, [shared('x'), shared('y')]);
  holdDone();
  const release = releaseClaim(hive);
  const assignees = () => Object.fromEntries(hive.tasks().tasks.map((c) => [c.id, c.assignee ?? null]));
  assert.equal(release('w1', 'claim-1'), true);
  assert.equal(assignees().x, 'w1', 'finished work never goes back to the pool');
  assert.notEqual(assignees().y, 'w1');
  assert.equal(release('w1', 'claim-1'), false, 'nothing left to release, so no hold and no retry pass');
  assert.equal(assignees().x, 'w1');
});

// camp-switched-off-cards-block-pool-worker: "all its cards are off" means nothing to wake for, not held off the pool.
const onlyPokeCamp = (hive) => writeProjectSwitches(hive.root(), { only: 'PokeCamp' }, ['PokeCamp', 'WWR'], 'lime');
const offCards = () => [card('off-todo', { project: 'WWR', priority: 'high' }), card('off-done', { project: 'WWR', status: 'done' })];

test('a worker whose own cards are all of switched-off projects claims a ready card of one that is on', async (t) => {
  const { hive } = await floor(t, [...offCards(), poolY()]);
  onlyPokeCamp(hive);
  const wake = wakeRig(hive);
  wake.runPoolPass();
  const y = byId(hive, 'y');
  assert.equal(y.assignee, 'w1');
  assert.equal(wake.dormantWakeModeFor('w1'), 'normal');
  assert.equal(wake.poolClaimOf('w1'), y.claimId);
  assert.equal(wake.poolWakeError({ id: 'pty', hive: { id: 'w1' }, poolClaimId: y.claimId }), undefined);
  assert.equal(byId(hive, 'off-todo').status, 'todo');
});

test('with no ready card that is on, that worker is still not woken or nudged for its off cards', async (t) => {
  const { hive } = await floor(t, offCards());
  onlyPokeCamp(hive);
  const wake = wakeRig(hive);
  wake.runPoolPass();
  assert.equal(wake.wakeModeFor('w1'), 'skip');
  assert.equal(wake.dormantWakeModeFor('w1'), 'skip');
  sendMail(hive);
  assert.equal(wake.wakeModeFor('w1'), 'normal');
});
