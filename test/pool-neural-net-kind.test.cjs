'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { WORK_KINDS, isWorkKind } = loadTs('src/shared/workKind.ts');

const NOW = '2026-12-10T12:00:00Z';
const PROJECT = 'Pilot project';
const pool = (id, kind) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium',
  createdAt: NOW, project: PROJECT, assignment: 'pool', kind
});
const worker = (id, kinds) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds, projects: [PROJECT] });
const pick = (cards, workers) => {
  const m = planPoolClaim(cards, { workers });
  return m ? [m.cardId, m.assignee] : null;
};

test('neural-net is a work kind', () => {
  assert.ok(WORK_KINDS.includes('neural-net'));
  assert.equal(isWorkKind('neural-net'), true);
});

test('a neural-net card goes to a worker whose kinds include neural-net', () => {
  assert.deepEqual(pick([pool('nn', 'neural-net')], [worker('froakie', ['neural-net'])]), ['nn', 'froakie']);
});

test('a generic code and research worker never gets a neural-net card', () => {
  assert.equal(pick([pool('nn', 'neural-net')], [worker('ada', ['code', 'research'])]), null);
});

test('the neural-net card waits for the neural-net worker past a free generic one', () => {
  assert.deepEqual(
    pick([pool('nn', 'neural-net')], [worker('ada', ['code', 'research']), worker('froakie', ['neural-net'])]),
    ['nn', 'froakie']);
});

test('a code card does not go to a neural-net-only worker', () => {
  assert.equal(pick([pool('c', 'code')], [worker('froakie', ['neural-net'])]), null);
});

test('a neural-net step on a mixed card is held for the neural-net worker', () => {
  const card = { ...pool('m', undefined), steps: [{ title: 'train', kind: 'neural-net' }, { title: 'wire', kind: 'code' }] };
  assert.equal(pick([card], [worker('ada', ['code', 'research'])]), null);
});

function edit(act, body, tasks = []) {
  return planTaskMessage({
    act, body, tasks, sender: 'god', isBoss: true, now: NOW,
    knownAgentIds: new Set(['god', 'froakie']), bossId: 'god',
    headOnBranch: () => 'a'.repeat(40)
  });
}

test('the Boss can create a neural-net pool card', () => {
  const r = edit('task-create', { title: 'Train it', assignment: 'pool', kind: 'neural-net', project: PROJECT });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.card.kind, 'neural-net');
});

test('the Boss can patch a card to kind neural-net', () => {
  const made = edit('task-create', { title: 'Train it', assignment: 'pool', kind: 'code', project: PROJECT });
  assert.equal(made.ok, true, made.reason);
  const r = edit('task-patch', { id: made.card.id, kind: 'neural-net' }, [made.card]);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.patch.kind, 'neural-net');
});
