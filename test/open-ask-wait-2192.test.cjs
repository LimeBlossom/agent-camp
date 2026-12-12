'use strict';

// Card 2192: a card that waits on Lime (an unanswered humanQA entry) never comes back to todo at
// unpark, never wakes its worker, never counts as a busy pool worker, and is swept to blocked.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { unparkPlan } = loadTs('src/main/taskPatch.ts');
const { dormantWakeReason } = loadTs('src/shared/dormantWake.ts');
const { openAskSweepPlan } = loadTs('src/main/autoUnblockDependents.ts');
const { planPoolClaim, workerOnlyWaitsOnLime } = loadTs('src/main/poolAssignment.ts');

const PARK = { parkedAt: '2026-12-07T06:00:00Z' };
const OPEN = [{ q: 'which way?', askedAt: '2026-12-07T05:00:00Z' }];
const ANSWERED = [{ q: 'which way?', a: 'left', askedAt: '2026-12-07T05:00:00Z', answeredAt: '2026-12-07T05:30:00Z' }];

test('unpark keeps a parked card blocked while its Lime ask is open, whenever the ask was raised', () => {
  const plan = unparkPlan([
    { id: 'before', status: 'blocked', assignee: 'w', parkedFrom: 'todo', ...PARK, humanQA: OPEN },
    { id: 'after', status: 'blocked', assignee: 'w', parkedFrom: 'doing', ...PARK, humanQA: [{ q: 'new', askedAt: '2026-12-07T06:30:00Z' }] },
    { id: 'answered', status: 'blocked', assignee: 'w', parkedFrom: 'todo', ...PARK, humanQA: ANSWERED },
    { id: 'dismissed', status: 'blocked', assignee: 'w', parkedFrom: 'todo', ...PARK, humanQA: [{ q: 'x', askedAt: '2026-12-07T05:00:00Z', dismissedAt: '2026-12-07T05:10:00Z' }] },
  ]);
  assert.deepEqual(plan.map((p) => [p.id, p.restored]), [['before', false], ['after', false], ['answered', true], ['dismissed', true]]);
});

test('unpark keeps a parked card blocked while a dependsOn is unfinished, and restores it once done', () => {
  const tasks = [
    { id: 'dep', status: 'doing' },
    { id: 'waits', status: 'blocked', assignee: 'w', parkedFrom: 'todo', ...PARK, dependsOn: ['dep'] },
    { id: 'dep-done', status: 'done' },
    { id: 'free', status: 'blocked', assignee: 'w', parkedFrom: 'todo', ...PARK, dependsOn: ['dep-done'] },
  ];
  const plan = unparkPlan(tasks);
  assert.deepEqual(plan.map((p) => [p.id, p.restored]), [['waits', false], ['free', true]]);
});

test('unpark keeps a parked backlog card blocked', () => {
  const plan = unparkPlan([{ id: 'shelved', status: 'blocked', assignee: 'w', parkedFrom: 'todo', ...PARK, backloggedAt: '2026-12-06T00:00:00Z' }]);
  assert.equal(plan[0].restored, false);
});

test('a dormant worker is not woken for a todo or doing card that waits on Lime', () => {
  for (const status of ['todo', 'doing']) {
    assert.equal(dormantWakeReason('w', [{ id: 'c', assignee: 'w', status, humanQA: OPEN }], []), null, status);
    assert.deepEqual(dormantWakeReason('w', [{ id: 'c', assignee: 'w', status, humanQA: ANSWERED }], []), { taskIds: ['c'], messageIds: [] }, status);
  }
});

test('the sweep finds todo and doing cards with an open ask only, and leaves done and blocked cards alone', () => {
  const plan = openAskSweepPlan([
    { id: 'todo-ask', status: 'todo', assignee: 'w', humanQA: OPEN },
    { id: 'doing-ask', status: 'doing', assignee: 'w', humanQA: OPEN },
    { id: 'todo-answered', status: 'todo', assignee: 'w', humanQA: ANSWERED },
    { id: 'done-ask', status: 'done', assignee: 'w', humanQA: OPEN },
    { id: 'blocked-ask', status: 'blocked', assignee: 'w', humanQA: OPEN },
  ]);
  assert.deepEqual(plan, [
    { id: 'todo-ask', assignee: 'w', from: 'todo' },
    { id: 'doing-ask', assignee: 'w', from: 'doing' },
  ]);
});

test('a pool card that waits on Lime is not claimed, and does not make its worker busy', () => {
  const card = (id, extra = {}) => ({ id, title: id, status: 'todo', project: 'PokeCamp', assignment: 'pool', kind: 'code', dependsOn: [], ...extra });
  const worker = { id: 'pool-1', restorable: true, dormant: true, live: false, kinds: ['code'], projects: ['PokeCamp'] };
  const asking = card('asking', { humanQA: OPEN });
  const free = card('free');
  const claim = planPoolClaim([asking], { workers: [worker] });
  assert.equal(claim, null);
  const both = planPoolClaim([asking, free], { workers: [worker] });
  assert.equal(both.cardId, 'free');
  const idle = { id: 'pool-2', restorable: true, dormant: true, live: false, kinds: ['code'], projects: ['PokeCamp'] };
  assert.equal(workerOnlyWaitsOnLime('pool-2', [{ ...asking, assignee: 'pool-2', status: 'doing' }]), true);
  assert.equal(planPoolClaim([{ ...asking, assignee: 'pool-2', status: 'todo' }, free], { workers: [idle] }).cardId, 'free');
});
