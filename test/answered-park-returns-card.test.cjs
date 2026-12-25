'use strict';

/**
 * Card camp-answered-park-returns-card: when what a worker parked for arrives, the card returns to that worker with no
 * Boss turn. A busy parker gets it held for a limited time (preferredUntil), then the pool may have it. A worker may
 * also patch a card it parked itself that nobody else holds. Each test drives the real writers and reads the card back.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { patchMyCard } = loadTs('src/main/workerTools.ts');

const T0 = '2026-12-09T10:00:00.000Z';
const PAST = '2026-12-09T11:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const BEAT = () => new Date().toISOString();

function card(id, extra = {}) {
  return { id, title: 'Card ' + id, status: 'todo', dependsOn: [], priority: 'high', createdAt: T0, updatedAt: T0, project: 'PokeCamp', kind: 'code', assignee: 'w1', assignment: 'pool', startedAt: T0, ...extra };
}

/** A card w1 parked: the harness releases it (settleHandoff rule e), as a real park does. */
async function floor(t, wait, more = [], extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-answered-park-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => ['w1', 'w2']);
  hive.setAgentIdleSource(() => true);
  const started = [];
  hive.setFreshStartHook((agentId, cardId) => { started.push([agentId, cardId]); });
  hive.writeTasks([card('c', { status: 'doing', ...extra }), ...more]);
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === 'c' ? { ...x, status: 'todo', workerWait: wait } : x)));
  const get = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const parked = get('c');
  assert.ok(!parked.assignee && parked.releasedBy === 'w1', 'the park released the card: ' + JSON.stringify(parked));
  started.length = 0;
  return { home, hive, get, started };
}

function assertBack(f, started = [['w1', 'c']]) {
  const c = f.get('c');
  assert.equal(c.workerWait, undefined, 'park ended');
  assert.equal(c.assignee, 'w1', 'the parker holds the card again: ' + JSON.stringify(c));
  assert.equal(c.releasedBy, undefined);
  assert.equal(c.status, 'todo');
  assert.deepEqual(f.started, started, 'who is started on the returned card');
}

/** The pool's plan for c at `now` with the given free workers. */
const claimOf = (f, ids, now = Date.now()) => {
  const workers = ids.map((id) => ({ id, dormant: true, live: false, restorable: true, kinds: ['code'], projects: ['PokeCamp'], role: 'Developer' }));
  const p = planPoolClaim(f.hive.tasks().tasks.filter((x) => x.id === 'c'), { workers, now });
  return p ? p.assignee : null;
};

const cardWait = { kind: 'card', id: 'gate' };
const GATE = () => card('gate', { assignee: 'w2', status: 'doing' });
const dateWait = (until) => ({ kind: 'date', until, at: T0 });

test('a park on a card that closes goes back to the worker who parked it', async (t) => {
  const f = await floor(t, cardWait, [GATE()]);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id === 'gate' ? { ...x, status: 'done' } : x)));
  assert.deepEqual(f.hive.releaseWorkerWaits({ now: BEAT() }), ['c']);
  assertBack(f);
});

test('a date park the Boss lifts goes back to the worker who parked it', async (t) => {
  const f = await floor(t, dateWait(FUTURE));
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', waitingOn: null, notesAppend: 'go ahead, one more capture' });
  assert.equal(out.ok, true, out.reason);
  assertBack(f);
});

test('a date park that expires goes back to the worker who parked it', async (t) => {
  const f = await floor(t, dateWait(PAST));
  assert.deepEqual(f.hive.releaseWorkerWaits({ now: BEAT() }), ['c']);
  assertBack(f);
});

test('a park lifted by a message in a routing pass starts the parker once the batch is stored', async (t) => {
  const f = await floor(t, dateWait(FUTURE));
  fs.writeFileSync(path.join(f.hive.root(), 'agents', 'god-1', 'outbox', 'lift.json'),
    JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c', waitingOn: null, notesAppend: 'go ahead' } }));
  await f.hive.routeSettled();
  assertBack(f);
});

test('a restart park released at app start goes back to the worker who parked it', async (t) => {
  const f = await floor(t, { kind: 'restart', why: 'live check' });
  assert.deepEqual(f.hive.releaseWorkerWaits({ now: BEAT(), appStart: true }), ['c']);
  assertBack(f);
});

test('a parker on another card gets it held for a limited time, then the pool may have it', async (t) => {
  const f = await floor(t, dateWait(PAST), [card('busy', { status: 'doing' })]);
  f.hive.releaseWorkerWaits({ now: BEAT() });
  const c = f.get('c');
  assert.equal(c.workerWait, undefined);
  assert.ok(!c.assignee, 'not forced onto a busy worker');
  assert.equal(c.assignment, 'pool');
  assert.equal(c.preferredAssignee, 'w1');
  const until = Date.parse(c.preferredUntil);
  assert.ok(until > Date.now(), 'held: ' + c.preferredUntil);
  assert.equal(claimOf(f, ['w2']), null, 'no other worker takes it while held');
  assert.equal(claimOf(f, ['w1', 'w2']), 'w1', 'the parker takes it once free');
  assert.equal(claimOf(f, ['w2'], until + 1), 'w2', 'after the hold the pool may have it');
});

test('a parker that cannot work (held, archived, unavailable) holds nothing: the pool may have the card at once', async (t) => {
  const f = await floor(t, dateWait(PAST));
  f.hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  f.hive.releaseWorkerWaits({ now: BEAT() });
  const c = f.get('c');
  assert.ok(!c.assignee);
  assert.equal(c.preferredUntil, undefined);
  assert.equal(claimOf(f, ['w2']), 'w2');
});

test('a card another worker has claimed stays theirs when the park ends', async (t) => {
  const f = await floor(t, dateWait(PAST));
  const raw = f.hive.tasks().tasks.map((x) => (x.id === 'c' ? { ...x, assignee: 'w2', claimId: 'k', claimedAt: T0, claimStartedAt: T0, workerWait: undefined } : x));
  f.hive.writeTasks(raw);
  assert.equal(f.get('c').assignee, 'w2');
});

// ---- the Boss's routing wins over the return ---------------------------------------------------------------------

function assertRoutedToW2(f) {
  const c = f.get('c');
  assert.equal(c.workerWait, undefined, 'park ended');
  assert.ok(!c.assignee, 'not given back to the parker: ' + JSON.stringify(c));
  assert.equal(c.preferredAssignee, 'w2');
  assert.deepEqual(f.started, []);
}

for (const [name, more] of [['free', []], ['busy', [card('busy', { status: 'doing' })]]]) {
  test(`a lift that hints another worker keeps that routing (parker ${name})`, async (t) => {
    const f = await floor(t, dateWait(FUTURE), more);
    const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', waitingOn: null, preferredAssignee: 'w2', notesAppend: 'give it to w2' });
    assert.equal(out.ok, true, out.reason);
    assertRoutedToW2(f);
  });
}

test('a hint set while the card was still parked keeps the card from the parker', async (t) => {
  const f = await floor(t, dateWait(PAST));
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', preferredAssignee: 'w2' });
  assert.equal(out.ok, true, out.reason);
  assert.equal(f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', notesAppend: 'mine' }).ok, false, 'routed to w2: not the parker\'s to take');
  f.hive.releaseWorkerWaits({ now: BEAT() });
  assertRoutedToW2(f);
});

test('a hint left from before the park does not keep the card from the parker', async (t) => {
  const f = await floor(t, dateWait(PAST), [], { preferredAssignee: 'w2' });
  f.hive.releaseWorkerWaits({ now: BEAT() });
  assertBack(f);
});

// ---- the worker's own patch ------------------------------------------------------------------------------------

const ctx = (f) => ({ hiveRoot: f.hive.root(), agentId: 'w1' });

test('a worker may patch a card it parked that nobody holds, and lifting it takes it back', async (t) => {
  const f = await floor(t, dateWait(FUTURE));
  const out = f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', waitingOn: null, notesAppend: 'the Boss replied' });
  assert.equal(out.ok, true, out.reason);
  assertBack(f, []); // it is in session already; a fresh start would cut its turn
});

test('a worker patching notes on its own open park keeps it released', async (t) => {
  const f = await floor(t, dateWait(FUTURE));
  const out = f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', notesAppend: 'still waiting' });
  assert.equal(out.ok, true, out.reason);
  const c = f.get('c');
  assert.ok(!c.assignee, 'still parked, still no session');
  assert.equal(c.releasedBy, 'w1');
  assert.ok(c.workerWait);
});

test('a worker starting a card held for it (parker was busy) takes it back', async (t) => {
  const f = await floor(t, dateWait(PAST), [card('busy', { status: 'doing' })]);
  f.hive.releaseWorkerWaits({ now: BEAT() });
  const out = f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', notesAppend: 'taking it' });
  assert.equal(out.ok, true, out.reason);
  assert.equal(f.get('c').assignee, 'w1');
});

test('a parker whose hold has run out is refused, though the hint still names it', async (t) => {
  const f = await floor(t, dateWait(PAST), [card('busy', { status: 'doing' })]);
  f.hive.releaseWorkerWaits({ now: BEAT() });
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id === 'c' ? { ...x, preferredUntil: PAST } : x)));
  assert.equal(f.get('c').preferredAssignee, 'w1');
  const out = f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', notesAppend: 'too late' });
  assert.equal(out.ok, false);
  assert.match(out.reason, /not assigned to you/);
  const mine = await patchMyCard({ id: 'c', notesAppend: 'x' }, { ...ctx(f), outboxDir: path.join(f.home, 'outbox') }, { timeoutMs: 1 });
  assert.match(mine.content[0].text, /belongs to nobody/);
});

test('another worker is still refused a parked card', async (t) => {
  const f = await floor(t, dateWait(FUTURE));
  const out = f.hive.applyTaskMessage('w2', 'task-patch', { id: 'c', notesAppend: 'mine now' });
  assert.equal(out.ok, false);
  assert.ok(!f.get('c').assignee);
});

test('patch_my_card accepts the parker and never names an empty owner when it refuses', async (t) => {
  const f = await floor(t, dateWait(FUTURE));
  const refused = await patchMyCard({ id: 'c', notesAppend: 'x' }, { hiveRoot: f.hive.root(), agentId: 'w2' });
  const text = refused.content[0].text;
  assert.equal(refused.isError, true);
  assert.match(text, /belongs to nobody/);
  const mine = await patchMyCard({ id: 'c', notesAppend: 'x' }, { ...ctx(f), outboxDir: path.join(f.home, 'outbox') }, { timeoutMs: 1 });
  assert.doesNotMatch(mine.content[0].text, /belongs to/);
});
