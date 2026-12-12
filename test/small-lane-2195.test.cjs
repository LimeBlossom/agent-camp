'use strict';
// Card task-20261207064927-2195: small cards get a small pipeline (card 2478: one card per claim, no batches).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { cardSteps, currentStep, isTestsStep } = loadTs('src/shared/cardSteps.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { smallAutoMerge } = loadTs('src/shared/smallLane.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');
const { doneTestsReadyRefusal } = loadTs('src/main/doneTestsReady.ts');

const NOW = Date.parse('2026-12-07T08:00:00Z');
const iso = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();
const card = (id, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: iso(1), project: 'PokeCamp', assignment: 'pool', kind: 'code', lane: 'small', ...extra });
const worker = (id) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['PokeCamp', 'Other'] });
const state = (extra = {}) => ({ workers: [worker('ada')], nowMs: NOW, ...extra });
const hasTests = (c) => cardSteps(c).some(isTestsStep);

test('a small card has no tests step and no checkpoint', () => {
  assert.equal(hasTests({ kind: 'code', lane: 'small' }), false);
  assert.equal(hasTests({ kind: 'code' }), true);
  assert.equal(currentStep({ kind: 'code', lane: 'small' }).tests, false);
  const tasks = [{ id: 'c1', title: 'T', status: 'doing', assignee: 'w', dependsOn: [], kind: 'code', lane: 'small' }];
  assert.equal(doneTestsReadyRefusal('w', { act: 'done', to: 'boss', subject: 'c1 done', body: 'c1' }, tasks, () => true, ['c1']), undefined);
});

test('lane is a Boss field: small or null, nothing else', () => {
  const make = (body) => planTaskMessage({ act: 'task-create', body: { title: 'T', project: 'PokeCamp', ...body }, sender: 'god', isBoss: true, tasks: [], now: '2026-12-07T08:00:00Z' });
  assert.equal(make({ lane: 'small' }).card.lane, 'small');
  assert.equal(make({ lane: 'big' }).ok, false);
});

test('escalate sends the card back to the normal pipeline, that card only', () => {
  const tasks = [card('a', { status: 'doing', assignee: 'w' }), card('b', { status: 'todo' })];
  const plan = planTaskMessage({ act: 'task-patch', body: { id: 'a', escalate: { reason: 'touches the merge engine' } }, sender: 'w', isBoss: false, tasks, now: '2026-12-07T08:00:00Z' });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.lane, undefined);
  assert.ok('lane' in plan.patch, 'lane is cleared in the patch');
  assert.equal(hasTests({ ...tasks[0], ...plan.patch }), true);
  assert.equal(hasTests(tasks[1]), false);
});

// Card 2478: small cards are claimed one at a time (one card per session); nothing is held for a batch.
test('one small card is claimed alone and at once, whatever its age or priority', () => {
  for (const extra of [{}, { priority: 'low' }, { createdAt: iso(1441) }]) {
    const claim = planPoolClaim([card('a', extra), card('b'), card('c')], state());
    assert.deepEqual(claim.batch.map((c) => c.id), [claim.cardId]);
  }
});

test('a high-priority small card starts at once', () => {
  assert.equal(planPoolClaim([card('a', { priority: 'high' })], state()).cardId, 'a');
});

test('a normal card is never held or batched', () => {
  const claim = planPoolClaim([card('n', { lane: undefined })], state());
  assert.deepEqual(claim.batch.map((c) => c.id), ['n']);
});

test('the worker view tells a small card to make one commit for the card', () => {
  const view = renderTaskView({ tasks: [card('a', { assignee: 'w', assignment: undefined })], agentId: 'w', isBoss: false, tasksPath: '/t', nowMs: NOW });
  assert.match(view, /ONE commit for this card/);
});

test('green small done auto-merges; red preflight, red-on-base miss or higher net go to the Boss', () => {
  const ok = { preflightGreen: true, redOnBasePassed: true, tokensNet: 'same' };
  assert.deepEqual(smallAutoMerge({ lane: 'small' }, ok), { merge: true });
  assert.equal(smallAutoMerge({ lane: 'small' }, { ...ok, preflightGreen: false }).merge, false);
  assert.equal(smallAutoMerge({ lane: 'small' }, { ...ok, redOnBasePassed: false }).merge, false);
  assert.equal(smallAutoMerge({ lane: 'small' }, { ...ok, tokensNet: 'higher' }).merge, false);
  assert.equal(smallAutoMerge({}, ok).merge, false);
});
