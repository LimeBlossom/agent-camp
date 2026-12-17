'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const loadTs = require('../test-support/load-ts.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { computeWaitingOn, isCardBlocked, migrateBlockedCards } = loadTs('src/main/autoUnblockDependents.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { kanbanColumns } = loadTs('src/shared/kanbanColumns.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

function makeTempHive() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-waiting-on-'));
  const hiveDir = path.join(dir, 'hive');
  fs.mkdirSync(hiveDir, { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'tasks.json'), JSON.stringify({ tasks: [] }));
  const mgr = new HiveManager(hiveDir);
  return { dir, hiveDir, mgr };
}

test('computeWaitingOn derives all typed wait kinds from card fields', () => {
  const dep = { id: 'dep-1', status: 'todo' };
  const doneDep = { id: 'dep-done', status: 'done' };
  const card = {
    id: 'c-1',
    status: 'todo',
    dependsOn: ['dep-1', 'dep-done'],
    humanQA: [{ q: 'Approve?', askedAt: '2026-12-06T10:00:00Z' }],
    review: { head: 'abc1234', requestedAt: '2026-12-06T11:00:00Z' },
    backloggedAt: '2026-12-06T12:00:00Z',
    parkedAt: '2026-12-06T13:00:00Z',
    bossTriage: { at: '2026-12-06T14:00:00Z', reason: 'legacy' },
  };
  const waits = computeWaitingOn(card, [dep, doneDep, card]);
  assert.deepEqual(waits, [
    { kind: 'card', id: 'dep-1' },
    { kind: 'lime', askedAt: '2026-12-06T10:00:00Z' },
    { kind: 'review', reviewer: '(unrouted)', head: 'abc1234', requestedAt: '2026-12-06T11:00:00Z' },
    { kind: 'backlog', at: '2026-12-06T12:00:00Z' },
    { kind: 'closing-time', at: '2026-12-06T13:00:00Z' },
    { kind: 'boss-triage', at: '2026-12-06T14:00:00Z', reason: 'legacy' },
  ]);
  assert.equal(isCardBlocked(card, [dep, doneDep, card]), true);
});

test('doing + any wait is derived blocked; done + any wait is not blocked', () => {
  const dep = { id: 'dep-1', status: 'todo' };
  const doingCard = { id: 'c-doing', status: 'doing', dependsOn: ['dep-1'] };
  const doneCard = { id: 'c-done', status: 'done', dependsOn: ['dep-1'] };
  assert.equal(isCardBlocked(doingCard, [dep, doingCard]), true);
  assert.equal(isCardBlocked(doneCard, [dep, doneCard]), false);
});

test('emptying dependsOn on a held card leaves it workable with no wait', () => {
  const card = { id: 'c-1', status: 'todo', dependsOn: [] };
  assert.deepEqual(computeWaitingOn(card, [card]), []);
  assert.equal(isCardBlocked(card, [card]), false);
});

test('task-create and task-patch reject status blocked', () => {
  const createRes = planTaskMessage({
    sender: 'boss',
    isBoss: true,
    act: 'task-create',
    body: {
      id: 'c-blocked',
      title: 'Should fail',
      status: 'blocked',
      project: 'PokeCamp',
      priority: 'medium',
      description: 'test',
    },
    tasks: [],
  });
  assert.equal(createRes.ok, false);

  const existing = {
    id: 'c-ok',
    title: 'Valid todo',
    status: 'todo',
    project: 'PokeCamp',
    priority: 'medium',
    description: 'test',
  };
  const patchRes = planTaskMessage({
    sender: 'grookey-1',
    isBoss: false,
    act: 'task-patch',
    body: { id: 'c-ok', status: 'blocked' },
    tasks: [existing],
  });
  assert.equal(patchRes.ok, false);
});

test('migrateBlockedCards converts stored blocked cards to todo/parkedFrom and adds bossTriage only when unexplained', () => {
  const nowIso = '2026-12-06T18:00:00.000Z';
  const tasks = [
    { id: 'dep-1', status: 'todo' },
    { id: 'b-dep', status: 'blocked', dependsOn: ['dep-1'], blockedReason: 'dependsOn' },
    { id: 'b-parked', status: 'blocked', parkedFrom: 'doing', parkedAt: '2026-12-06T10:00:00Z' },
    { id: 'b-unexplained', status: 'blocked', blockedReason: 'mystery' },
  ];
  const migrated = migrateBlockedCards(tasks, nowIso);
  assert.equal(migrated[1].status, 'todo');
  assert.equal(migrated[1].bossTriage, undefined);
  assert.equal(migrated[2].status, 'doing');
  assert.equal(migrated[2].bossTriage, undefined);
  assert.equal(migrated[3].status, 'todo');
  assert.deepEqual(migrated[3].bossTriage, { at: nowIso, reason: 'mystery' });
});

test('kanbanColumns and openCards derive blocked from waitingOn (doing + wait = blocked)', () => {
  const tasks = [
    { id: 'c-todo', status: 'todo', assignee: 'w1' },
    { id: 'c-doing-wait', status: 'doing', assignee: 'w1', humanQA: [{ q: 'Approve?', askedAt: '2026-12-06T10:00:00Z' }] },
    { id: 'c-done-wait', status: 'done', assignee: 'w1', review: { requestedAt: '2026-12-06T10:00:00Z' } },
  ];
  const cols = Object.fromEntries(kanbanColumns(tasks).columns.map((c) => [c.key, c.cards.map((x) => x.id)]));
  assert.deepEqual(cols.todo, ['c-todo']);
  assert.deepEqual(cols.doing, []);
  assert.deepEqual(cols.blocked, ['c-doing-wait']);
  assert.deepEqual(cols.done, ['c-done-wait']);
  assert.deepEqual(openCards('w1', tasks).map((c) => c.id), ['c-todo']);
});

test('a handed-off card waiting on a review, the gate or a merge ask is in the review column (the gate in merging) ahead of other waits, but an open Lime ask is blocked', () => {
  const when = '2026-12-06T10:00:00Z';
  const tasks = [
    { id: 'r-review', status: 'doing', assignee: 'w1', review: { by: 'rev', requestedAt: when } },
    { id: 'r-verify', status: 'doing', assignee: 'w1', verifying: { branch: 'b', since: when } },
    { id: 'r-merge', status: 'doing', assignee: 'w1', approveAction: { q: 'Merge?' } },
    { id: 'r-both', status: 'doing', assignee: 'w1', review: { requestedAt: when }, humanQA: [{ q: 'Q?', askedAt: when }] },
    { id: 'r-done', status: 'done', assignee: 'w1', review: { requestedAt: when } },
    { id: 'r-dep', status: 'doing', assignee: 'w1', dependsOn: ['r-review'] },
  ];
  const board = kanbanColumns(tasks);
  const cols = Object.fromEntries(board.columns.map((c) => [c.key, c.cards.map((x) => x.id)]));
  assert.deepEqual(board.columns.map((c) => c.key), ['todo', 'doing', 'review', 'merging', 'blocked', 'done']);
  assert.deepEqual(cols.review, ['r-review', 'r-merge']);
  assert.deepEqual(cols.merging, ['r-verify']);
  assert.deepEqual(cols.blocked, ['r-both', 'r-dep']);
  assert.deepEqual(cols.done, ['r-done']);
});

test('migrateBlockedCardsToWaitingOn backs up tasks.json, maps merges/LIME_ASK, and is idempotent', () => {
  const { dir, hiveDir } = makeTempHive();
  const mgr = new HiveManager(() => dir);
  const tasksPath = path.join(hiveDir, 'tasks.json');
  const before = {
    tasks: [
      { id: 'm-merged', status: 'blocked', merges: [{ sha: 'abc1234', repo: '/r', target: 'main' }] },
      { id: 'm-lime', status: 'blocked', notes: 'awaiting Lime decision' },
      { id: 'm-ok', status: 'todo' },
    ],
  };
  fs.writeFileSync(tasksPath, JSON.stringify(before));
  const res = mgr.migrateBlockedCardsToWaitingOn('2026-12-06T18:00:00.000Z');
  assert.deepEqual(res.migrated, ['m-merged', 'm-lime']);
  assert.deepEqual(res.unexplained.map((u) => u.id), ['m-lime']);
  assert.ok(res.backup && fs.existsSync(res.backup));
  assert.deepEqual(JSON.parse(fs.readFileSync(res.backup, 'utf8')), before);
  const after = JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks;
  assert.equal(after[0].status, 'todo');
  assert.ok(after[0].review);
  assert.equal(after[1].status, 'todo');
  assert.deepEqual(after[1].bossTriage, { at: '2026-12-06T18:00:00.000Z', reason: 'lime-ask-note' });

  const again = mgr.migrateBlockedCardsToWaitingOn('2026-12-06T18:01:00.000Z');
  assert.deepEqual(again, { migrated: [], unexplained: [] });
});

test('harness-owned wait fields are absent from tool schemas and refused on task-patch/task-create', () => {
  const forbidden = ['review', 'bossTriage', 'unityBroker', 'parkedFrom', 'parkedAt', 'workerWait'];
  for (const toolName of ['create_card', 'patch_card']) {
    const tool = CAMP_MCP_TOOLS.find((t) => t.name === toolName);
    for (const field of forbidden) {
      assert.equal(field in tool.inputSchema.properties, false, `${toolName} must not expose ${field}`);
    }
  }

  const baseCard = { id: 'c1', title: 'T', status: 'todo', project: 'PokeCamp', priority: 'medium', description: 'd' };
  for (const field of forbidden) {
    const patchRes = planTaskMessage({
      sender: 'boss',
      isBoss: true,
      act: 'task-patch',
      body: { id: 'c1', [field]: null },
      tasks: [baseCard],
      now: '2026-12-06T18:00:00.000Z',
    });
    assert.equal(patchRes.ok, false, `task-patch with ${field} must be refused`);
    assert.match(patchRes.reason, /not allowed/);

    const createRes = planTaskMessage({
      sender: 'boss',
      isBoss: true,
      act: 'task-create',
      body: { id: 'c2', title: 'T2', project: 'PokeCamp', [field]: 'x' },
      tasks: [],
      now: '2026-12-06T18:00:00.000Z',
    });
    assert.equal(createRes.ok, false, `task-create with ${field} must be refused`);
    assert.match(createRes.reason, /not allowed/);
  }
});

test('bossTriage clears on real waits, todo/doing, or done; review clears on done or rework; emptying dependsOn makes held card workable', () => {
  const held = { id: 'c1', status: 'todo', dependsOn: ['dep-1'], blockedReason: 'dependsOn' };
  const cleared = planTaskMessage({
    sender: 'boss',
    isBoss: true,
    act: 'task-patch',
    body: { id: 'c1', dependsOn: [] },
    tasks: [held, { id: 'dep-1', status: 'todo' }],
    now: '2026-12-06T18:00:00.000Z',
  });
  assert.equal(cleared.ok, true);
  assert.equal(isCardBlocked({ ...held, ...cleared.patch }, []), false);

  const triaged = {
    id: 'c2',
    status: 'todo',
    bossTriage: { at: '2026-12-06T18:00:00.000Z', reason: 'mystery' },
    humanQA: [{ q: 'Backlog?', a: 'Backlog it' }],
  };
  for (const body of [
    { id: 'c2', status: 'todo' },
    { id: 'c2', status: 'doing' },
    { id: 'c2', status: 'done', merge: false },
    { id: 'c2', humanQAAppend: { q: 'Approve?', answers: 'yes_no' } },
    { id: 'c2', backloggedAt: '2026-12-06T18:05:00.000Z', backlogQuote: 'Backlog it' },
    { id: 'c2', dependsOn: ['dep-1'] },
  ]) {
    const res = planTaskMessage({
      sender: 'boss',
      isBoss: true,
      act: 'task-patch',
      body,
      tasks: [triaged, { id: 'dep-1', status: 'todo' }],
      now: '2026-12-06T18:05:00.000Z',
    });
    assert.equal(res.ok, true, res.reason);
    assert.equal('bossTriage' in res.patch && res.patch.bossTriage === undefined, true, `bossTriage must clear for ${JSON.stringify(body)}`);
  }

  const reviewed = { id: 'c3', status: 'todo', review: { requestedAt: '2026-12-06T18:00:00.000Z' } };
  for (const body of [
    { id: 'c3', status: 'todo' },
    { id: 'c3', status: 'doing' },
    { id: 'c3', status: 'done', merge: false },
  ]) {
    const res = planTaskMessage({
      sender: 'boss',
      isBoss: true,
      act: 'task-patch',
      body,
      tasks: [reviewed],
      now: '2026-12-06T18:05:00.000Z',
    });
    assert.equal(res.ok, true, res.reason);
    assert.equal('review' in res.patch && res.patch.review === undefined, true, `review must clear for ${JSON.stringify(body)}`);
  }
});
