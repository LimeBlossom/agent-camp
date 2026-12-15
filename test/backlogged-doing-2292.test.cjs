'use strict';

// Card task-20261207194000-2292: a card in status 'doing' with backloggedAt set
// must not hold a when:idle restart, must not count as busy in the pool or fleet,
// must move out of 'doing' when parked, and existing bad cards must be migrated.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const loadTs = require('../test-support/load-ts.cjs');
const { RestartPending, floorWork, floorIdle } = loadTs('src/main/restartPending.ts');
const { planPoolClaim, diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');
const { currentCard } = loadTs('src/shared/agentCurrentCard.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { isCardBlocked, cardColumn } = loadTs('src/shared/waitingOn.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const BACKLOGGED_AT = '2026-12-07T18:20:00.000Z';

function makeTempHive(tasks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-backlogged-doing-2292-'));
  const hiveDir = path.join(dir, 'hive');
  fs.mkdirSync(hiveDir, { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'tasks.json'), JSON.stringify({ tasks }));
  return { dir, hiveDir, tasksPath: path.join(hiveDir, 'tasks.json'), mgr: new HiveManager(() => dir) };
}

test('a doing card with backloggedAt set does not hold a when:idle restart', () => {
  const tasks = [
    { id: 'wwr-policy-adoption-check-dec1', status: 'doing', backloggedAt: BACKLOGGED_AT, assignee: 'bulbasaur' }
  ];
  const work = floorWork({
    live: [],
    bossId: 'god',
    tasks,
    agents: { bulbasaur: {} },
    inToolCall: [],
    maintenance: []
  });
  assert.equal(floorIdle(work), true);

  let fired = 0;
  const rp = new RestartPending({
    root: () => null,
    fire: () => { fired++; return { ok: true }; },
    released: () => {},
    mailBoss: () => {},
    log: () => {},
    now: () => new Date('2026-12-07T19:40:00.000Z')
  });
  const res = rp.set('god', tasks, work, 'restart');
  assert.equal(res.ok, true);
  assert.equal(fired, 1);
  assert.deepEqual(rp.state()?.inFlight, []);
});

test('pool does not count a worker as busy when its doing card has backloggedAt set', () => {
  const cards = [
    { id: 'wwr-policy-adoption-check-dec1', status: 'doing', backloggedAt: BACKLOGGED_AT, assignee: 'bulbasaur', project: 'WWR' },
    { id: 'queued-pool-card', status: 'todo', assignment: 'pool', project: 'WWR', kind: 'code', priority: 'normal', createdAt: '2026-12-07T19:00:00.000Z' }
  ];
  const state = {
    workers: [
      { id: 'bulbasaur', dormant: true, restorable: true, kinds: ['code'], projects: ['WWR'] }
    ]
  };
  const diag = diagnosePoolNoProposal(cards, state);
  const row = diag.workers.find((w) => w.id === 'bulbasaur');
  assert.equal(row?.busyCards, false);

  const claim = planPoolClaim(cards, state);
  assert.equal(claim?.cardId, 'queued-pool-card');
  assert.equal(claim?.assignee, 'bulbasaur');
});

const busyRow = (cards) => diagnosePoolNoProposal(cards, { workers: [{ id: 'bulbasaur', dormant: true, restorable: true, kinds: ['code'], projects: ['WWR'] }] }).workers.find((w) => w.id === 'bulbasaur');
const POOL_CARD = { id: 'queued-pool-card', status: 'todo', assignment: 'pool', project: 'WWR', kind: 'code', priority: 'normal', createdAt: '2026-12-07T19:00:00.000Z' };

test('worker whose only card is a dependency-blocked pool todo is not busy', () => {
  const cards = [
    { id: 'dep', status: 'todo', assignee: 'other', project: 'WWR' },
    { id: 'held', status: 'todo', assignment: 'pool', assignee: 'bulbasaur', project: 'WWR', dependsOn: ['dep'] },
    POOL_CARD
  ];
  assert.equal(isCardBlocked(cards[1], cards), true);
  assert.equal(busyRow(cards)?.busyCards, false);
});

test('worker whose only card is a doing card with an open humanQA ask is not busy', () => {
  const cards = [
    { id: 'held', status: 'doing', assignee: 'bulbasaur', project: 'WWR', humanQA: [{ q: 'which?', askedAt: '2026-12-07T19:00:00.000Z' }] },
    POOL_CARD
  ];
  assert.equal(isCardBlocked(cards[0], cards), true);
  assert.equal(busyRow(cards)?.busyCards, false);
});

test('worker whose only card is status-blocked is not busy', () => {
  const cards = [{ id: 'held', status: 'blocked', assignee: 'bulbasaur', project: 'WWR' }, POOL_CARD];
  assert.equal(busyRow(cards)?.busyCards, false);
});

test('worker with one unblocked doing card is busy', () => {
  const cards = [{ id: 'held', status: 'doing', assignee: 'bulbasaur', project: 'WWR' }, POOL_CARD];
  assert.equal(busyRow(cards)?.busyCards, true);
});

test('fleet/floor currentCard ignores a doing card with backloggedAt set', () => {
  const parkedDoing = {
    id: 'wwr-policy-adoption-check-dec1',
    title: 'Parked doing card',
    status: 'doing',
    backloggedAt: BACKLOGGED_AT,
    assignee: 'bulbasaur'
  };
  assert.equal(currentCard([parkedDoing], 'bulbasaur'), null);

  const activeTodo = {
    id: 'active-todo',
    title: 'Active todo card',
    status: 'todo',
    assignee: 'bulbasaur',
    createdAt: '2026-12-07T19:00:00.000Z'
  };
  const cur = currentCard([parkedDoing, activeTodo], 'bulbasaur', { working: true });
  assert.equal(cur?.id, 'active-todo');
  assert.equal(cur?.more, 0);
});

test('parking a doing card (setting backloggedAt) moves its status out of doing', () => {
  const card = { id: 'c1', title: 'Active work', status: 'doing', assignee: 'bulbasaur', dependsOn: [] };
  const plan = planTaskMessage({
    act: 'task-patch',
    body: { id: 'c1', backloggedAt: BACKLOGGED_AT },
    sender: 'harness',
    isBoss: true,
    tasks: [card],
    now: '2026-12-07T19:40:00.000Z'
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.patch.backloggedAt, BACKLOGGED_AT);
  assert.notEqual(plan.patch.status, undefined);
  assert.notEqual(plan.patch.status, 'doing');
  const next = { ...card, ...plan.patch };
  assert.equal(isCardBlocked(next, [next]), true);
  assert.equal(cardColumn(next, [next]), 'blocked');
});

test('migrateBackloggedDoingCards moves existing doing+backloggedAt cards out of doing while keeping them parked', () => {
  const { mgr, tasksPath } = makeTempHive([
    { id: 'wwr-policy-adoption-check-dec1', status: 'doing', backloggedAt: BACKLOGGED_AT, assignee: 'god' },
    { id: 'active-doing', status: 'doing', assignee: 'charmander' },
    { id: 'already-todo-parked', status: 'todo', backloggedAt: BACKLOGGED_AT, assignee: 'bulbasaur' }
  ]);
  const migrated = mgr.migrateBackloggedDoingCards();
  assert.deepEqual(migrated, ['wwr-policy-adoption-check-dec1']);

  const after = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks;
  const fixed = after.find((t) => t.id === 'wwr-policy-adoption-check-dec1');
  assert.notEqual(fixed.status, 'doing');
  assert.equal(fixed.status, 'todo');
  assert.equal(fixed.backloggedAt, BACKLOGGED_AT);
  assert.equal(after.find((t) => t.id === 'active-doing').status, 'doing');
  assert.equal(after.find((t) => t.id === 'already-todo-parked').status, 'todo');

  // Idempotent on second run.
  assert.deepEqual(mgr.migrateBackloggedDoingCards(), []);
});

test('patchTask moves a doing card out of doing when backloggedAt is set directly', () => {
  const { mgr, tasksPath } = makeTempHive([
    { id: 'ui-shelved', status: 'doing', assignee: 'bulbasaur' }
  ]);
  assert.equal(mgr.patchTask('ui-shelved', { backloggedAt: BACKLOGGED_AT }), true);
  const after = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks;
  const card = after.find((t) => t.id === 'ui-shelved');
  assert.equal(card.status, 'todo');
  assert.equal(card.backloggedAt, BACKLOGGED_AT);
});

test('parking a doing pool card succeeds', () => {
  const card = { id: 'p1', title: 'Pool work', status: 'doing', assignment: 'pool', project: 'WWR', assignee: 'bulbasaur', dependsOn: [] };
  const plan = planTaskMessage({
    act: 'task-patch',
    body: { id: 'p1', backloggedAt: BACKLOGGED_AT },
    sender: 'harness',
    isBoss: true,
    tasks: [card],
    now: '2026-12-07T19:40:00.000Z'
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.patch.status, 'todo');
  assert.equal(plan.patch.backloggedAt, BACKLOGGED_AT);
});
