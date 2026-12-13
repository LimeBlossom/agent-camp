'use strict';

/**
 * Single-card spawned workers (card 2009). A spawn request records the card(s) the worker exists
 * for. When the last of them closes the worker is archived, a different card cannot be assigned to
 * it (the refusal points at the pool), a status-only wake of its card is refused, and a change
 * request on its card releases the card to the pool and retires the worker.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const {
  spawnedForFromRequest,
  retiredOnClose,
  singleCardAssignmentRefusal,
  singleCardWakeRefusal,
  singleCardChangeRequestRelease
} = loadTs('src/shared/spawnedWorkers.ts');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const worker = (id, spawnedFor, extra = {}) => ({ id, archived: false, ...(spawnedFor ? { spawnedFor } : {}), ...extra });
const card = (id, extra = {}) => ({ id, status: 'doing', assignee: 'worker-a', assignment: 'manual', ...extra });

test('a spawn request records the card(s) the worker exists for', () => {
  assert.deepEqual(spawnedForFromRequest({ objective: 'x', cardId: 'wwr-form-astra' }), { ok: true, cards: ['wwr-form-astra'] });
  assert.deepEqual(spawnedForFromRequest({ objective: 'x', cards: ['a-1', 'b-2'] }), { ok: true, cards: ['a-1', 'b-2'] });
  assert.deepEqual(spawnedForFromRequest({ objective: 'x' }), { ok: true, cards: [] });
  assert.equal(spawnedForFromRequest({ objective: 'x', cardId: '../escape' }).ok, false);
  assert.equal(spawnedForFromRequest({ objective: 'x', cards: 'a-1' }).ok, false);
});

test('the last recorded card closing retires the worker; an earlier close does not', () => {
  const agents = [worker('worker-a', ['c-1', 'c-2']), worker('worker-b', ['c-9'])];
  const oneOpen = [{ id: 'c-1', status: 'done' }, { id: 'c-2', status: 'doing' }];
  assert.deepEqual(retiredOnClose('c-1', agents, oneOpen), []);
  const allDone = [{ id: 'c-1', status: 'done' }, { id: 'c-2', status: 'done' }];
  assert.deepEqual(retiredOnClose('c-2', agents, allDone), ['worker-a']);
  assert.deepEqual(retiredOnClose('c-9', agents, [{ id: 'c-9', status: 'done' }]), ['worker-b']);
});

test('a worker with no recorded cards (legacy spawn) or already archived is never retired by a close', () => {
  const agents = [worker('legacy', undefined), worker('gone', ['c-1'], { archived: true })];
  assert.deepEqual(retiredOnClose('c-1', agents, [{ id: 'c-1', status: 'done' }]), []);
});

test('assigning a different card to a single-card worker is refused and points at the pool', () => {
  const agents = [worker('worker-a', ['c-1'])];
  assert.equal(singleCardAssignmentRefusal('c-1', 'worker-a', agents), undefined);
  const why = singleCardAssignmentRefusal('c-other', 'worker-a', agents);
  assert.match(why, /worker-a/);
  assert.match(why, /c-1/);
  assert.match(why, /pool/);
  assert.equal(singleCardAssignmentRefusal('c-other', 'worker-free', [worker('worker-free', undefined)]), undefined);
});

test('a status-only wake of a single-card worker card is refused so the old worker is never woken', () => {
  const agents = [worker('worker-a', ['c-1'])];
  const owned = card('c-1', { status: 'blocked' });
  assert.match(singleCardWakeRefusal(owned, { status: 'todo' }, agents), /pool|assignee/);
  assert.match(singleCardWakeRefusal(owned, { status: 'doing' }, agents), /pool|assignee/);
  assert.equal(singleCardWakeRefusal(owned, { status: 'todo', assignee: 'worker-b' }, agents), undefined);
  assert.equal(singleCardWakeRefusal(owned, { status: 'todo', assignment: 'pool' }, agents), undefined);
  assert.equal(singleCardWakeRefusal(owned, { notesAppend: 'x' }, agents), undefined);
});

test('a change request on a single-card worker card releases it to the pool and retires the worker', () => {
  const agents = [worker('worker-a', ['c-1'])];
  const blocked = card('c-1', { status: 'blocked' });
  assert.deepEqual(singleCardChangeRequestRelease(blocked, agents), {
    patch: { assignment: 'pool', assignee: '', status: 'todo' },
    archive: 'worker-a'
  });
  assert.equal(singleCardChangeRequestRelease(card('c-free', { status: 'blocked' }), agents), undefined);
});

const fs2 = require('node:fs');
const os = require('node:os');
const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const rmTree = require('../test-support/rm-tree.cjs');

const BASE = { dependsOn: [], createdAt: '2026-12-05T00:00:00Z', title: 'Card' };

/** A hive on a temp home with a Boss, a spawned worker and a free worker (the real routeOnce path). */
async function floor(t, cards) {
  const home = fs2.mkdtempSync(path.join(os.tmpdir(), 'md-spawn-2009-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w-sp', name: 'Spawned', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w-free', name: 'Free', provider: 'claude', cwd: home });
  hive.recordSpawnedFor('w-sp', ['c-1']);
  hive.writeTasks(cards);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const registry = () => hive.registry().agents;
  const send = (agent, msg) => {
    fs2.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', `${Math.random().toString(36).slice(2)}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { hive, card, registry, send };
}

test('spawn request cards are persisted to the registry for the spawned worker (behaviour)', async (t) => {
  const { registry } = await floor(t, [{ ...BASE, id: 'c-1', status: 'doing', assignee: 'w-sp', assignment: 'manual' }]);
  assert.deepEqual(registry()['w-sp'].spawnedFor, ['c-1']);
  assert.equal(registry()['w-free'].spawnedFor, undefined);
});

test('the live done close archives a single-card spawned worker whose last card closes (behaviour)', async (t) => {
  const { hive, registry, send, card } = await floor(t, [
    { ...BASE, id: 'c-1', status: 'doing', assignee: 'w-sp', assignment: 'manual' }
  ]);
  const ok = hive.patchTask('c-1', { status: 'done' });
  assert.equal(ok, true);
  assert.equal(card('c-1').status, 'done');
  assert.equal(registry()['w-sp'].archived, true, 'the worker is archived when its only card is done');
  assert.equal(registry()['w-free'].archived, false, 'an unrelated worker is untouched');
});

test('a done close does not archive a spawned worker that still holds another recorded card (behaviour)', async (t) => {
  const { hive, registry } = await floor(t, [
    { ...BASE, id: 'c-1', status: 'doing', assignee: 'w-sp', assignment: 'manual' },
    { ...BASE, id: 'c-2', status: 'doing', assignee: 'w-sp', assignment: 'manual' }
  ]);
  hive.recordSpawnedFor('w-sp', ['c-1', 'c-2']);
  assert.equal(hive.patchTask('c-1', { status: 'done' }), true);
  assert.equal(registry()['w-sp'].archived, false, 'c-2 is still open');
});

test('assigning a different card to a single-card worker through task-patch is refused and points at the pool (behaviour)', async (t) => {
  const { card, send } = await floor(t, [
    { ...BASE, id: 'c-1', status: 'doing', assignee: 'w-sp', assignment: 'manual' },
    { ...BASE, id: 'c-2', status: 'todo', assignee: '', assignment: 'manual' }
  ]);
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c-2', assignee: 'w-sp' } });
  assert.equal(card('c-2').assignee, '', 'the other card is not handed to the retired-on-close worker');
  assert.equal(card('c-1').assignee, 'w-sp', 'the worker keeps its own card');
});

test('a status-only wake of a single-card worker card through task-patch is refused (behaviour)', async (t) => {
  const { card, send } = await floor(t, [
    { ...BASE, id: 'c-1', status: 'blocked', assignee: 'w-sp', assignment: 'manual' }
  ]);
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c-1', status: 'todo' } });
  assert.equal(card('c-1').status, 'blocked', 'the status-only wake did not move the card');
  assert.equal(card('c-1').assignee, 'w-sp');
});

test('planTaskMessage refuses another card for the spawned worker with the pool pointer (behaviour)', () => {
  const tasks = [
    { ...BASE, id: 'c-1', status: 'doing', assignee: 'w-sp', assignment: 'manual' },
    { ...BASE, id: 'c-2', status: 'todo', assignee: '', assignment: 'manual' }
  ];
  const plan = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now: '2026-12-06T00:00:00Z', closingTime: false, knownAgentIds: ['w-sp', 'w-free'], poolOwnerSettled: undefined, bossId: 'god-1', spawnedWorkers: [{ id: 'w-sp', archived: false, spawnedFor: ['c-1'] }], body: { id: 'c-2', assignee: 'w-sp' } });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /pool/);
});

test('wiring: processSpawnRequest reads the recorded cards', () => {
  assert.match(indexSource(), /spawnedForFromRequest\(/, 'processSpawnRequest reads the recorded cards');
});
