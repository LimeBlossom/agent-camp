'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const {
  AgentSdkScheduler, AGENT_SDK_INCOMPLETE_RETRY_MS, AGENT_SDK_INCOMPLETE_MAX_RETRIES, COMPLETED_WORK_HISTORY_LIMIT,
  routeSdkAgentSpawn, sdkAgentSpawnDeps, SDK_AGENT_MODEL_CHOICE
} = loadTs('src/main/agentSdkScheduler.ts');

const AGENT = 'squirtle';
const CARD = 'camp-tier-walk-phantom-sol-step';
const BEAT_MS = 15_000;
const SUCCESS = { ok: true, exit: 'done', text: '', turns: 16, costUsd: 0.4, resumed: true, dormant: false };
const mail = (id, extra = {}) => ({ id, to: AGENT, from: 'boss', act: 'request', ...extra });
const RETRY_BEATS = Math.ceil(AGENT_SDK_INCOMPLETE_RETRY_MS / BEAT_MS);

function fixture({ run = async () => SUCCESS, card = {}, store = new Map(), start = 1_000_000 } = {}) {
  let now = start;
  const task = { id: CARD, assignee: AGENT, status: 'todo', kind: 'code', ...card };
  const tasks = [task];
  const inbox = [];
  const picks = [];
  const works = [];
  const wakes = [];
  const logs = [];
  const deps = {
    enrolled: () => [AGENT],
    cwdOf: () => '/fake-worktree',
    tasks: () => tasks,
    inbox: () => inbox.slice(),
    prompt: (_id, pick, work) => { picks.push(pick); works.push(work); return 'fake prompt'; },
    wake: async (req) => { wakes.push(req); return run(req, { task, inbox }); },
    pane: () => {},
    log: (event) => logs.push(event),
    now: () => now,
    loadCompletedWork: (id, scope) => store.get(JSON.stringify([scope, id])),
    // Persist through JSON, as the real receipt store does.
    saveCompletedWork: (id, value, scope) => store.set(JSON.stringify([scope, id]), JSON.parse(JSON.stringify(value)))
  };
  const scheduler = new AgentSdkScheduler(deps);
  const beat = () => { now += BEAT_MS; return scheduler.tick(); };
  const saved = () => store.get(JSON.stringify(['', AGENT]));
  return { task, tasks, inbox, picks, works, wakes, logs, beat, store, saved, now: () => now };
}

test('a successful wake that leaves its card todo is retried once per retry interval, not every beat', async () => {
  const r = fixture();
  assert.deepEqual(await r.beat(), [AGENT]);
  for (let i = 0; i < RETRY_BEATS - 1; i++) assert.deepEqual(await r.beat(), [], `beat ${i + 2} waits out the retry interval`);
  assert.deepEqual(await r.beat(), [AGENT]);
  assert.equal(r.wakes.length, 2);
  assert.deepEqual(await r.beat(), [], 'the retry is not repeated on the next beat');
});

test('the retry prompt says the last wake ended without done and names the card', async () => {
  const r = fixture();
  await r.beat();
  for (let i = 0; i < RETRY_BEATS; i++) await r.beat();
  assert.equal(r.works.length, 2);
  assert.deepEqual(r.works[0].retry, []);
  assert.deepEqual(r.works[1].retry, [CARD]);
});

test('an incomplete wake is logged with its card and attempt count', async () => {
  const r = fixture();
  await r.beat();
  const incomplete = r.logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete');
  assert.equal(incomplete.length, 1);
  assert.equal(incomplete[0].agentId, AGENT);
  assert.deepEqual(incomplete[0].taskIds, [CARD]);
  assert.equal(incomplete[0].attempt, 1);
});

test('retries stop at the cap, log one give-up, and never loop', async () => {
  const r = fixture();
  for (let i = 0; i < (AGENT_SDK_INCOMPLETE_MAX_RETRIES + 2) * RETRY_BEATS + 1; i++) await r.beat();
  assert.equal(r.wakes.length, 1 + AGENT_SDK_INCOMPLETE_MAX_RETRIES);
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-incomplete-giveup').length, 1);
  for (let i = 0; i < 2 * RETRY_BEATS; i++) await r.beat();
  assert.equal(r.wakes.length, 1 + AGENT_SDK_INCOMPLETE_MAX_RETRIES, 'no wake after the give-up');
});

test('a wake that closes the card is not incomplete and does not retry', async () => {
  const r = fixture({ run: async (_req, { task }) => { task.status = 'done'; return SUCCESS; } });
  await r.beat();
  for (let i = 0; i < 3 * RETRY_BEATS; i++) await r.beat();
  assert.equal(r.wakes.length, 1);
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete').length, 0);
});

test('a wake that moves the card to blocked is not incomplete and does not retry', async () => {
  const r = fixture({ run: async (_req, { task }) => { task.status = 'blocked'; return SUCCESS; } });
  await r.beat();
  for (let i = 0; i < 3 * RETRY_BEATS; i++) await r.beat();
  assert.equal(r.wakes.length, 1);
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete').length, 0);
});

test('a wake that advances the card step is progress, not an incomplete wake', async () => {
  // A non-tests step is finished by stepsDone; a tests step would be finished by testsReady instead.
  const steps = [{ title: 'implement', kind: 'code' }, { title: 'verify', kind: 'code' }];
  const r = fixture({
    card: { steps },
    run: async (_req, { task }) => { task.stepsDone = [{ step: 1 }]; return SUCCESS; }
  });
  await r.beat();
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete').length, 0);
});

test('a failed wake keeps its existing backoff and is not logged as incomplete', async () => {
  const r = fixture({ run: async () => ({ ...SUCCESS, ok: false, exit: 'error', error: 'boom' }) });
  await r.beat();
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete').length, 0);
});

const incompleteFor = (logs, id) => logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete' && e.taskIds.includes(id));
const OTHER = 'camp-other-card';

test('a due retry card that is not the lead keeps its count and is not dispatched again on the next beat', async () => {
  const r = fixture();
  await r.beat(); // CARD alone: attempt 1, retry due in one interval
  for (let i = 0; i < RETRY_BEATS - 1; i++) await r.beat();
  // A new card arrives ahead of CARD, so CARD rides along as a non-lead [RETRY] card.
  r.tasks.unshift({ id: OTHER, assignee: AGENT, status: 'todo', kind: 'code' });
  assert.deepEqual(await r.beat(), [AGENT]);
  assert.deepEqual(r.picks[1].taskIds, [OTHER, CARD]);
  assert.deepEqual(r.works[1].retry, [CARD]);
  assert.deepEqual(incompleteFor(r.logs, CARD).map((e) => e.attempt), [1], 'the non-lead retry card was not worked, so no attempt');
  assert.deepEqual(incompleteFor(r.logs, OTHER).map((e) => e.attempt), [1], 'the lead counted its attempt');
  assert.deepEqual(await r.beat(), [], 'neither card is dispatched again before its retry is due');
});

test('a stuck lead never gives up a second card that was not led; the second card is led once the lead gives up', async () => {
  const r = fixture();
  r.tasks.push({ id: OTHER, assignee: AGENT, status: 'todo', kind: 'code' });
  // CARD leads every wake until its attempts pass the cap and it gives up; OTHER rides along, unworked.
  const leadWakes = AGENT_SDK_INCOMPLETE_MAX_RETRIES + 1;
  for (let i = 0; i < (leadWakes + 2) * RETRY_BEATS; i++) await r.beat();
  assert.equal(r.picks.filter((p) => p.taskIds[0] === CARD).length, leadWakes, 'CARD led until its cap');
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-incomplete-giveup' && e.taskIds.includes(CARD)).length, 1);
  const giveupAt = r.logs.findIndex((e) => e.kind === 'agent-sdk-incomplete-giveup' && e.taskIds.includes(CARD));
  const firstOtherAttempt = r.logs.findIndex((e) => e.kind === 'agent-sdk-wake-incomplete' && e.taskIds.includes(OTHER));
  assert.ok(firstOtherAttempt > giveupAt, 'OTHER burned no attempt while the lead was still being led');
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-incomplete-giveup' && e.taskIds.includes(OTHER)).length, 0, 'OTHER was not given up');
  assert.ok(r.picks.some((p) => p.taskIds[0] === OTHER), 'OTHER is led once the lead has given up');
  assert.equal(incompleteFor(r.logs, OTHER)[0].attempt, 1, 'its first led wake is its first attempt');
});

test('a second card is led once a closed lead is out of the way', async () => {
  let runs = 0;
  const r = fixture({ run: async (_req, { task }) => { runs += 1; if (runs === 2) task.status = 'done'; return SUCCESS; } });
  r.tasks.push({ id: OTHER, assignee: AGENT, status: 'todo', kind: 'code' });
  await r.beat(); // CARD led, OTHER held as a non-lead
  for (let i = 0; i < 3 * RETRY_BEATS; i++) await r.beat(); // CARD led again and closed; OTHER comes due
  assert.deepEqual(r.picks.slice(0, 3).map((p) => p.taskIds[0]), [CARD, CARD, OTHER], 'OTHER is led on the wake after the lead closed');
  const ledWakes = r.picks.filter((p) => p.taskIds[0] === OTHER).length;
  assert.equal(incompleteFor(r.logs, OTHER).length, ledWakes, 'an attempt is counted only on a wake that led the card');
  assert.equal(incompleteFor(r.logs, OTHER)[0].attempt, 1, 'its first led wake is its first attempt');
});

test('every card a wake listed is held for the retry interval, not only the lead', async () => {
  const r = fixture();
  r.tasks.push({ id: OTHER, assignee: AGENT, status: 'todo', kind: 'code' });
  assert.deepEqual(await r.beat(), [AGENT]);
  assert.deepEqual(r.picks[0].taskIds, [CARD, OTHER]);
  for (let i = 0; i < RETRY_BEATS - 1; i++) assert.deepEqual(await r.beat(), [], `beat ${i + 2} waits out the retry interval`);
  assert.deepEqual(await r.beat(), [AGENT]);
  assert.deepEqual(r.picks[1].taskIds, [CARD, OTHER], 'both retry cards ride the due retry together');
  assert.deepEqual(incompleteFor(r.logs, CARD).map((e) => e.attempt), [1, 2], 'the lead counted one attempt per wake');
  assert.deepEqual(incompleteFor(r.logs, OTHER), [], 'the non-lead was not worked, so it burned no attempt');
  assert.deepEqual(await r.beat(), [], 'nothing is dispatched again before the next retry is due');
});

test('a non-lead card left open by a wake is not re-picked on the very next beat', async () => {
  const r = fixture();
  r.tasks.push({ id: OTHER, assignee: AGENT, status: 'todo', kind: 'code' });
  await r.beat();
  await r.beat();
  assert.equal(r.wakes.length, 1, 'the second beat is not a wake');
  assert.deepEqual(incompleteFor(r.logs, OTHER), [], 'no attempt burned on the next beat');
});

test('a wake with exit other than done but ok is still judged on the card alone', async () => {
  const r = fixture({ run: async () => ({ ...SUCCESS, exit: 'some-future-ok-exit' }) });
  await r.beat();
  assert.equal(incompleteFor(r.logs, CARD).length, 1);
});

test('retry state round-trips through the real receipt reader across a restart', async () => {
  const store = new Map();
  const a = fixture({ store });
  await a.beat();
  assert.deepEqual(a.saved().incomplete.map((e) => e[0]), [CARD]);
  // A new scheduler (an app restart) reads the stored receipt.
  const b = fixture({ store, start: a.now() });
  for (let i = 0; i < RETRY_BEATS - 1; i++) assert.deepEqual(await b.beat(), [], 'the restart keeps the hold');
  assert.deepEqual(await b.beat(), [AGENT]);
  assert.deepEqual(b.works[0].retry, [CARD]);
  assert.deepEqual(incompleteFor(b.logs, CARD).map((e) => e.attempt), [2], 'the count survived the restart');
});

test('an old receipt with no incomplete field still reads and holds the card', async () => {
  const store = new Map();
  const a = fixture({ store });
  await a.beat();
  const old = { ...a.saved() };
  delete old.incomplete;
  store.set(JSON.stringify(['', AGENT]), old);
  const b = fixture({ store, start: a.now() });
  for (let i = 0; i < 2 * RETRY_BEATS; i++) assert.deepEqual(await b.beat(), []);
  assert.equal(b.logs.filter((e) => e.kind === 'agent-sdk-receipt-error').length, 0);
});

test('a card changed mid-wake is not incomplete and is eligible again at once', async () => {
  const r = fixture({ run: async (_req, { task }) => { if (!task.description) task.description = 'Boss edited the card'; return SUCCESS; } });
  await r.beat();
  assert.equal(incompleteFor(r.logs, CARD).length, 0);
  assert.deepEqual(await r.beat(), [AGENT], 'the changed card is new work');
});

test('a mail-only wake and a rework for a card that is not runnable log no incomplete row', async () => {
  const r = fixture({ card: { status: 'done' } });
  r.inbox.push(mail('m1'));
  assert.deepEqual(await r.beat(), [AGENT]);
  r.inbox.push(mail('m2', { rework: 'card-not-mine' }));
  assert.deepEqual(await r.beat(), [AGENT]);
  assert.equal(r.picks[0].taskIds.length + r.picks[1].taskIds.length, 0);
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-wake-incomplete').length, 0);
  assert.equal(r.logs.filter((e) => e.kind === 'agent-sdk-wake' && e.ok === false).length, 0);
});

test('retry entries are dropped when the card closes or moves to another agent', async () => {
  const r = fixture();
  r.tasks.push({ id: OTHER, assignee: AGENT, status: 'todo', kind: 'code' });
  await r.beat();
  await r.beat();
  assert.deepEqual(r.saved().incomplete.map((e) => e[0]).sort(), [CARD, OTHER].sort());
  r.task.status = 'done';
  r.tasks[1].assignee = 'charmander';
  r.inbox.push(mail('m1')); // gives the agent a wake so its receipt is written again
  await r.beat();
  assert.deepEqual(r.saved().incomplete, []);
});

test('retry entries are capped like receipts', async () => {
  const store = new Map();
  const many = Array.from({ length: COMPLETED_WORK_HISTORY_LIMIT + 10 }, (_, i) => [`gone-${i}`, 1, 0]);
  store.set(JSON.stringify(['', AGENT]), { version: 1, tasks: [], messages: [], incomplete: many });
  const r = fixture({ store });
  await r.beat();
  assert.ok(r.saved().incomplete.length <= COMPLETED_WORK_HISTORY_LIMIT, `kept ${r.saved().incomplete.length}`);
  assert.ok(r.saved().incomplete.some((e) => e[0] === CARD), 'the newest entry is kept');
});

// The PTY spawn path for an SDK agent: no PTY, one audit row per agent, and a beat only when no wake is in flight.
function spawnRoute() {
  const beats = [];
  const logs = [];
  const running = new Set();
  const deps = { running: (id) => running.has(id), beat: () => beats.push(1), log: (e) => logs.push(e), logged: new Set() };
  return { beats, logs, running, call: (id = AGENT) => routeSdkAgentSpawn(id, deps) };
}

test('a refused PTY spawn for an SDK agent logs one audit row per agent per app run', () => {
  const s = spawnRoute();
  for (let i = 0; i < 5; i++) assert.equal(s.call().ok, false);
  s.call('bulbasaur');
  const rows = s.logs.filter((e) => e.kind === 'spawn-refused');
  assert.deepEqual(rows.map((e) => e.agentId), [AGENT, 'bulbasaur']);
});

test('a refused PTY spawn starts a beat only when the agent has no wake in flight', () => {
  const s = spawnRoute();
  s.call();
  assert.equal(s.beats.length, 1);
  s.running.add(AGENT);
  s.call();
  s.call();
  assert.equal(s.beats.length, 1, 'no beat while the wake runs');
});

test('a throwing audit log keeps its row for the next spawn and still starts the beat', () => {
  const beats = [];
  const rows = [];
  let broken = true;
  const deps = {
    running: () => false,
    beat: () => beats.push(1),
    log: (e) => { if (broken) throw new Error('disk full'); rows.push(e); },
    logged: new Set()
  };
  assert.equal(routeSdkAgentSpawn(AGENT, deps).ok, false);
  assert.equal(beats.length, 1, 'the beat starts although the row did not');
  broken = false;
  routeSdkAgentSpawn(AGENT, deps);
  assert.deepEqual(rows.map((e) => e.agentId), [AGENT], 'the row is written on the next spawn');
  assert.equal(beats.length, 2);
});

test('an SDK agent spawn through the production wiring starts a scheduler wake and never a PTY', async () => {
  const tasks = [{ id: CARD, assignee: AGENT, status: 'todo', kind: 'code' }];
  const logs = [];
  const wakes = [];
  const pending = [];
  const scheduler = new AgentSdkScheduler({
    enrolled: () => [AGENT], cwdOf: () => '/fake-worktree', tasks: () => tasks, inbox: () => [],
    prompt: () => 'fake prompt', wake: async (req) => { wakes.push(req); return SUCCESS; },
    pane: () => {}, log: (e) => logs.push(e), now: () => 1_000_000
  });
  const deps = sdkAgentSpawnDeps(scheduler, () => { pending.push(scheduler.tick()); }, (e) => logs.push(e), new Set());
  const res = routeSdkAgentSpawn(AGENT, deps);
  await Promise.all(pending);
  assert.equal(res.ok, false);
  assert.equal(wakes.length, 1, 'the spawn became one scheduler wake');
  assert.equal(logs.filter((e) => e.kind === 'spawn-refused').length, 1);
});

test('the renderer fresh-start pick keeps the current engine on the SDK agent answer, with no error', async () => {
  const code = ts.transpileModule(readFileSync('src/renderer/src/hooks/freshEngine.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const requireStub = (name) => name === '@/store/config' ? { buildSpawnCommand: () => 'other' } : { sameEntry: (a, b) => a.provider === b.provider && a.model === b.model };
  new Function('exports', 'require', 'window', code)(exports, requireStub, { cth: { chooseAgentModel: async () => SDK_AGENT_MODEL_CHOICE } });
  const current = { provider: 'claude', model: 'claude-sonnet-5-6', command: 'claude' };
  assert.equal(SDK_AGENT_MODEL_CHOICE.quotaBlocked, false);
  assert.equal(await exports.freshEngine(AGENT, false, current, {}), current);
});

// index.ts keeps the model-choice short-circuit for SDK agents (a source check, as before).
const main = indexSource();
test('index.ts uses the model-choice constant for SDK agents', () => {
  assert.match(main, /if \(isAgentSdkAgent\(agentId\)\) return SDK_AGENT_MODEL_CHOICE;/);
});

// Alongside the behaviour test above: a PTY fallback for an SDK agent in index.ts fails this line.
test('index.ts routes an SDK agent PTY spawn through the scheduler deps', () => {
  assert.match(main, /routeSdkAgentSpawn\(agentId, sdkAgentSpawnDeps\(/);
});
