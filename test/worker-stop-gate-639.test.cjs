'use strict';

/**
 * Card 639: a worker cannot end its turn holding a doing card in silence (Fennekin, card 414).
 *
 * Seams these tests pin (the implement step builds them):
 *  - HookServer Stop for any agent except the Boss returns the block {decision:'block', reason} when the agent holds a
 *    doing card with no exit since its last prompt and no wait, with the fixed text STOP_TEXT.
 *  - HiveManager keeps a per-agent SET of exit entries {cardId or null, kind}, added only when the harness ACCEPTS a
 *    done, request, query or propose (cardId null covers every doing card) or applies a stepDone/testsReady that parks the card.
 *    hive.exitSignals(agentId) lists the entries; hive.onPromptDelivered(agentId, sessionId) clears the set and the
 *    block counters (called by the UserPromptSubmit hook and by every harness prompt delivery).
 *  - src/main/stallWork.ts: stallWorkFor(input) -> {pending, skip} for ANY agent (no pool test), and
 *    StallSkipLog.note(agentId, cardId, why or null) -> row or null (null why clears the last-why).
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
  id: electron,
  filename: electron,
  loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const BASE = { dependsOn: [], createdAt: '2026-12-21T00:00:00Z', project: 'PokeCamp' };
const stopText = (id) => `card ${id} is still doing: send mcp__camp__finish_card with your result, or tell boss what blocks it`;
const doing = (id, extra = {}) => ({ id, title: 'Card ' + id, assignee: 'w1', status: 'doing', ...BASE, ...extra });

async function floor(t, cards = [doing('A')]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-stop-gate-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => ['w1']);
  await hive.ensureAgent({ id: 'ctl', name: 'Control', provider: 'claude', cwd: home });
  hive.writeTasks([...cards, doing('ctl-card', { assignee: 'ctl' })]);
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (agent, payload) => server.handle({ agent_id: agent, session_id: 's1', ...payload });
  const stop = (extra = {}, agent = 'w1') => fire(agent, { hook_event_name: 'Stop', ...extra });
  const prompt = () => fire('w1', { hook_event_name: 'UserPromptSubmit' });
  let n = 0;
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', 'm' + (n++) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const ask = (act, cardId) => send('w1', { to: 'god-1', act, subject: 'Question ' + act, body: 'What now?', ...(cardId ? { cardId } : {}) });
  const entries = () => hive.exitSignals('w1');
  return { home, hive, server, stop, prompt, send, ask, entries, fire };
}

const blocked = (r, id) => { assert.equal(r.decision, 'block'); assert.equal(r.reason, stopText(id)); };
/** A pass only counts when the gate is live: a control agent holding a silent doing card must be blocked in the same floor. */
async function passes(r, f) {
  assert.notEqual(r?.decision, 'block', 'the Stop is not blocked');
  blocked(await f.fire('ctl', { hook_event_name: 'Stop' }), 'ctl-card');
}

// --- Gate: blocked, passes, exits ---

test('a Stop with a doing card and no exit is blocked with the fixed text', async (t) => {
  const f = await floor(t);
  blocked(await f.stop(), 'A');
});

test('a Stop with stop_hook_active passes', async (t) => {
  const f = await floor(t);
  await passes(await f.stop({ stop_hook_active: true }), f);
});

test('an engine that omits stop_hook_active is blocked once, then the second Stop passes', async (t) => {
  const f = await floor(t);
  blocked(await f.stop(), 'A');
  await passes(await f.stop(), f);
});

test('the Boss keeps its own Stop guard and gets no worker block', async (t) => {
  const f = await floor(t, [doing('A', { assignee: 'god-1' })]);
  await passes(await f.stop({}, 'god-1'), f);
});

test('a worker with no doing card is not blocked', async (t) => {
  const f = await floor(t, [doing('A', { status: 'todo' })]);
  await passes(await f.stop(), f);
});

test('a Stop is blocked for every role, not only pool workers (a role agent holding a card)', async (t) => {
  const f = await floor(t, []);
  await f.hive.ensureAgent({ id: 'keeper-1', name: 'Fennekin', provider: 'claude', cwd: f.home });
  f.hive.writeTasks([doing('K', { assignee: 'keeper-1' }), doing('ctl-card', { assignee: 'ctl' })]);
  blocked(await f.stop({}, 'keeper-1'), 'K');
});

for (const wait of [{ review: { state: 'open' } }, { verifying: true }, { workerWait: { reason: 'review' } }, { baseCheck: { state: 'running' } }]) {
  test('a doing card with a Camp or Boss wait passes: ' + Object.keys(wait)[0], async (t) => {
    const f = await floor(t, [doing('A', wait)]);
    await passes(await f.stop(), f);
  });
}

test('a worker on hold passes, so a paused agent gets no extra turn', async (t) => {
  const f = await floor(t);
  f.hive.setOnHold?.('w1', true);
  await passes(await f.stop(), f);
});

for (const act of ['request', 'query', 'propose']) {
  test('an accepted ' + act + ' naming the doing card lets the Stop pass', async (t) => {
    const f = await floor(t);
    await f.ask(act, 'A');
    await passes(await f.stop(), f);
  });
}

test('an accepted done for the doing card lets the Stop pass', async (t) => {
  const f = await floor(t);
  await f.send('w1', { to: 'god-1', act: 'done', cardId: 'A', subject: 'A done', body: 'Done.' });
  await passes(await f.stop(), f);
});

test('an ask naming card A does not cover doing card B', async (t) => {
  const f = await floor(t, [doing('A'), doing('B')]);
  await f.ask('query', 'A');
  blocked(await f.stop(), 'B');
});

test('a refused ask (to a worker, which is refused) records no exit', async (t) => {
  const f = await floor(t);
  await f.hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: f.home });
  await f.send('w1', { to: 'w2', act: 'request', subject: 'Please', body: 'Do work', cardId: 'A' });
  assert.deepEqual(f.entries(), []);
  blocked(await f.stop(), 'A');
});

test('a stepDone on a multi-step card that stays doing and this agent\'s does not cover the card', async (t) => {
  const steps = [{ title: 'one', kind: 'code' }, { title: 'two', kind: 'code' }, { title: 'three', kind: 'code' }];
  const f = await floor(t, [doing('A', { steps, step: 1 })]);
  await f.send('w1', { to: 'god-1', act: 'task-patch', body: { id: 'A', stepDone: { step: 1, summary: 'ok' } } });
  blocked(await f.stop(), 'A');
});

test('a failed finish_card (done refused on a card the sender does not hold) leaves the Stop blocked', async (t) => {
  const f = await floor(t, [doing('A'), doing('Z', { assignee: 'w2' })]);
  await f.send('w1', { to: 'god-1', act: 'done', cardId: 'Z', subject: 'Z done', body: 'Done.' });
  assert.deepEqual(f.entries(), []);
  blocked(await f.stop(), 'A');
});

// --- A done Camp holds (precheck, size, typecheck, ff-merge) is finished work: it covers its own card ---

const holdDone = (f, cardId, agent = 'w1') => {
  const dir = path.join(f.hive.agentDir(agent), 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `1798134088268-000003-done-${cardId}.json`);
  fs.writeFileSync(file, JSON.stringify({ to: 'god-1', act: 'done', cardId, subject: cardId + ' done', body: 'Done.' }), 'utf8');
  return file;
};

test('a doing card whose done waits in precheck does not block the Stop', async (t) => {
  const f = await floor(t);
  holdDone(f, 'A');
  await passes(await f.stop(), f);
});

test('a pending done for card A does not cover doing card B', async (t) => {
  const f = await floor(t, [doing('A'), doing('B')]);
  holdDone(f, 'A');
  blocked(await f.stop(), 'B');
});

test("another agent's pending done covers nothing", async (t) => {
  const f = await floor(t);
  await f.hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: f.home });
  holdDone(f, 'A', 'w2');
  blocked(await f.stop(), 'A');
});

test('a refused done (renamed away from .json) still blocks the Stop', async (t) => {
  const f = await floor(t);
  const file = holdDone(f, 'A');
  fs.renameSync(file, file + '.refused');
  blocked(await f.stop(), 'A');
});

// --- Prompt delivery re-arms the gate ---

test('a new prompt re-arms the gate after an accepted exit', async (t) => {
  const f = await floor(t);
  await f.ask('query', 'A');
  await passes(await f.stop(), f);
  await f.prompt();
  blocked(await f.stop(), 'A');
});

test('onPromptDelivered (a harness delivery, no UserPromptSubmit hook) clears the exits and the block counter', async (t) => {
  const f = await floor(t);
  blocked(await f.stop(), 'A');
  f.hive.onPromptDelivered('w1', 's1');
  blocked(await f.stop(), 'A');
  await f.ask('query', 'A');
  f.hive.onPromptDelivered('w1', 's1');
  assert.deepEqual(f.entries(), []);
});

test('a new session id clears the exit entries', async (t) => {
  const f = await floor(t);
  await f.ask('query', 'A');
  await passes(await f.stop(), f);
  blocked(await f.fire('w1', { hook_event_name: 'Stop', session_id: 's2' }), 'A');
});

test('mail delivered to the inbox while the turn runs does not clear an accepted exit', async (t) => {
  const f = await floor(t);
  await f.ask('query', 'A');
  await f.send('god-1', { to: 'w1', act: 'inform', subject: 'Note on A', body: 'FYI', cardId: 'A' });
  await passes(await f.stop(), f);
  assert.equal(f.entries().length, 1);
});

test('a Boss note appended to the card after the accepted ask does not expire the exit', async (t) => {
  const f = await floor(t);
  await f.ask('query', 'A');
  f.hive.patchTask('A', { notes: 'Boss note' });
  await passes(await f.stop(), f);
});

test('a restart-resumed session that ends its turn with the card doing is blocked', async (t) => {
  const f = await floor(t);
  await f.fire('w1', { hook_event_name: 'SessionStart', source: 'resume' });
  await f.prompt();
  blocked(await f.stop(), 'A');
});

// --- The exit set (r7 rows) ---

test('named query A then named query B then Stop passes both', async (t) => {
  const f = await floor(t, [doing('A'), doing('B')]);
  await f.ask('query', 'A');
  await f.ask('query', 'B');
  assert.deepEqual(f.entries().map((e) => e.cardId).sort(), ['A', 'B'], 'A survives B\'s accept');
  await passes(await f.stop(), f);
});

test('cardless ask then named ask keeps agent-wide cover', async (t) => {
  const f = await floor(t, [doing('A'), doing('B')]);
  await f.ask('query');
  await f.ask('query', 'A');
  assert.ok(f.entries().some((e) => e.cardId === null && e.kind === 'query'), 'the cardless entry survives');
  await passes(await f.stop(), f);
});

test('named ask then cardless ask covers every doing card', async (t) => {
  const f = await floor(t, [doing('A'), doing('B')]);
  await f.ask('query', 'A');
  await f.ask('query');
  await passes(await f.stop(), f);
});

test('query and propose about same card keep both entries', async (t) => {
  const f = await floor(t);
  await f.ask('query', 'A');
  await f.ask('propose', 'A');
  assert.deepEqual(f.entries().map((e) => e.kind).sort(), ['propose', 'query']);
});

test('duplicate accept keeps one entry and later ask keeps earlier entry', async (t) => {
  const f = await floor(t, [doing('A'), doing('B')]);
  await f.ask('query', 'A');
  await f.ask('query', 'A');
  assert.equal(f.entries().length, 1);
  await f.ask('query', 'B');
  assert.equal(f.entries().length, 2);
  assert.ok(f.entries().some((e) => e.cardId === 'A'));
});

test('two open queries: answering A alone keeps cover, answering both blocks', async (t) => {
  const f = await floor(t, [doing('A'), doing('B')]);
  await f.ask('query', 'A');
  await f.ask('query', 'B');
  await f.send('god-1', { to: 'w1', act: 'inform', subject: 'Answer A', body: 'Go', cardId: 'A', inReplyTo: 'A' });
  f.hive.answerAsk?.('w1', 'A');
  await passes(await f.stop(), f);
  f.hive.answerAsk?.('w1', 'B');
  blocked(await f.stop({}), 'A');
});

// --- Stall coverage: any agent holding a doing card, pool or not ---

test('a non-pool agent with an idle doing card gets stall-ladder work', () => {
  const { stallWorkFor } = loadTs('src/main/stallWork.ts');
  const r = stallWorkFor({
    agentId: 'keeper-1', paused: false,
    tasks: [{ id: 'K', status: 'doing', assignee: 'keeper-1', title: 'K' }],
    inbox: [], waitingOnRun: new Set(), campHeld: new Set(), stuckHeld: false, nameable: ['K']
  });
  assert.deepEqual(r.pending.taskIds, ['K']);
  assert.equal(r.skip, null);
});

test('a stuck-escalation hold drops the card and names the hold as the skip reason', () => {
  const { stallWorkFor } = loadTs('src/main/stallWork.ts');
  const r = stallWorkFor({
    agentId: 'keeper-1', paused: false,
    tasks: [{ id: 'K', status: 'doing', assignee: 'keeper-1', title: 'K' }],
    inbox: [], waitingOnRun: new Set(), campHeld: new Set(), stuckHeld: true, nameable: ['K']
  });
  assert.equal(r.pending, null);
  assert.equal(r.skip, 'stuck-hold');
});

test('the stuck hold lifts when a rework patches the card', () => {
  const { StuckEscalator } = loadTs('src/main/stuckEscalation.ts');
  const logs = [];
  const e = new StuckEscalator({ name: (id) => id, send: () => {}, log: (r) => logs.push(r) });
  const cards = [{ id: 'K', status: 'doing', assignee: 'keeper-1' }];
  e.nudged('keeper-1', cards); e.nudged('keeper-1', cards); e.nudged('keeper-1', cards);
  assert.equal(e.holds('keeper-1', cards), true);
  e.cardPatched('god-1', 'K');
  assert.equal(e.holds('keeper-1', cards), false);
});

test('each filter that drops a doing card is named: paused, run wait, camp hold, base check', () => {
  const { stallWorkFor } = loadTs('src/main/stallWork.ts');
  const task = (extra = {}) => ({ id: 'K', status: 'doing', assignee: 'keeper-1', title: 'K', ...extra });
  const base = { agentId: 'keeper-1', paused: false, inbox: [], waitingOnRun: new Set(), campHeld: new Set(), stuckHeld: false, nameable: ['K'] };
  assert.equal(stallWorkFor({ ...base, tasks: [task()], paused: true }).skip, 'paused');
  assert.equal(stallWorkFor({ ...base, tasks: [task()], waitingOnRun: new Set(['K']) }).skip, 'unity-run');
  assert.equal(stallWorkFor({ ...base, tasks: [task()], campHeld: new Set(['K']) }).skip, 'camp-hold');
  assert.equal(stallWorkFor({ ...base, tasks: [task({ baseCheck: { state: 'running' } })] }).skip, 'base-check');
});

test('a usage-limit hold gives the ladder no work until its reset time passes or the hold clears', () => {
  const { stallWorkFor } = loadTs('src/main/stallWork.ts');
  const at = (now, limitWait) => stallWorkFor({
    agentId: 'keeper-1', paused: false, limitWait, now,
    tasks: [{ id: 'K', status: 'doing', assignee: 'keeper-1', title: 'K' }],
    inbox: [], waitingOnRun: new Set(), campHeld: new Set(), stuckHeld: false, nameable: ['K']
  });
  const wait = { provider: 'codex', resetAtMs: 5000 };
  assert.deepEqual([at(4999, wait).pending, at(4999, wait).skip], [null, null]);
  assert.deepEqual(at(5000, wait).pending.taskIds, ['K'], 'reset time passed');
  assert.deepEqual(at(4999, undefined).pending.taskIds, ['K'], 'hold cleared early');
  assert.equal(at(9_000_000, { provider: 'codex' }).pending, null, 'no known reset time: held until the hold clears');
});

test('the stall-watch-skip row is logged once per change, again after the last-why is cleared, and again for a new card', () => {
  const { StallSkipLog } = loadTs('src/main/stallWork.ts');
  const log = new StallSkipLog();
  assert.deepEqual(log.note('keeper-1', 'K', 'stuck-hold'), { agentId: 'keeper-1', cardId: 'K', why: 'stuck-hold' });
  assert.equal(log.note('keeper-1', 'K', 'stuck-hold'), null, 'same reason, same card: not per beat');
  assert.equal(log.note('keeper-1', 'K', null), null, 'work resumed: cleared, nothing logged');
  assert.notEqual(log.note('keeper-1', 'K', 'stuck-hold'), null, 'later silence for the same reason logs again');
  assert.notEqual(log.note('keeper-1', 'L', 'stuck-hold'), null, 'a new card logs again');
});

test('a restart-resumed session with no activity is nudged like any quiet doing card', () => {
  const { stallWorkFor } = loadTs('src/main/stallWork.ts');
  const r = stallWorkFor({
    agentId: 'keeper-1', paused: false, resumed: true,
    tasks: [{ id: 'K', status: 'doing', assignee: 'keeper-1', title: 'K' }],
    inbox: [], waitingOnRun: new Set(), campHeld: new Set(), stuckHeld: false, nameable: ['K']
  });
  assert.deepEqual(r.pending.taskIds, ['K']);
});

// --- Card 2026-12-23 unity park: a doing card parked on a Unity run passes while its request is still queued or running ---

const PARK = { unityBroker: { at: '2026-12-23T18:00:00Z' } };
/** Files a request for card cardId under the worker's queue; dir is '' (queued) or '.running'; queue is 'unity-requests' or 'job-requests'. */
function queueRequest(f, agent, cardId, dir = '', queue = 'unity-requests') {
  const d = path.join(f.home, 'hive', 'agents', agent, queue, dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'req-' + cardId + '.json'), JSON.stringify({ cardId, executeMethod: 'X.Y.Z' }), 'utf8');
}

test('a doing card parked on a Unity run with the request queued does not block the Stop', async (t) => {
  const f = await floor(t, [doing('A', PARK)]);
  queueRequest(f, 'w1', 'A');
  await passes(await f.stop(), f);
});

test('a doing card parked on a Unity run with the request running does not block the Stop', async (t) => {
  const f = await floor(t, [doing('A', PARK)]);
  queueRequest(f, 'w1', 'A', '.running');
  await passes(await f.stop(), f);
});

test('a doing card whose park has no request left still blocks the Stop', async (t) => {
  const f = await floor(t, [doing('A', PARK)]);
  blocked(await f.stop(), 'A');
});

test('a parked card with a live request and a plain doing card blocks on the plain one', async (t) => {
  const f = await floor(t, [doing('A', PARK), doing('B')]);
  queueRequest(f, 'w1', 'A');
  blocked(await f.stop(), 'B');
});

test('a doing card parked on a background job with the request queued does not block the Stop', async (t) => {
  const f = await floor(t, [doing('A', PARK)]);
  queueRequest(f, 'w1', 'A', '', 'job-requests');
  await passes(await f.stop(), f);
});

test('a doing card parked on a background job with the request running does not block the Stop', async (t) => {
  const f = await floor(t, [doing('A', PARK)]);
  queueRequest(f, 'w1', 'A', '.running', 'job-requests');
  await passes(await f.stop(), f);
});
