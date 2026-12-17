'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');
const { hasOpenAsk } = loadTs('src/shared/taskLedger.ts');
const { noProgressPendingWork } = loadTs('src/main/quotaWatch.ts');

const NOW = '2026-12-07T00:00:00Z';

function poolCard(id, extra = {}) {
  return { id, title: id, status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', assignment: 'pool', kind: 'code', ...extra };
}

function worker(id, extra = {}) {
  return {
    id, dormant: false, restorable: true, live: true, idle: true, startInFlight: false, onHold: false,
    quotaHeld: false, wakingMail: false, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'], needs: [], ...extra
  };
}

const state = (workers) => ({ mode: 'on', closingTime: false, restartPending: false, workers });

test('worker matching project on card A and kind on card B matches no card and gets a blocker', () => {
  const cards = [
    poolCard('A', { project: 'PokeCamp', kind: 'research' }),
    poolCard('B', { project: 'WWR', kind: 'code' })
  ];
  const d = diagnosePoolNoProposal(cards, state([worker('w1')]));
  const w = d.workers[0];
  assert.ok(w.blockers.length > 0, 'blockers: ' + JSON.stringify(w.blockers));
  assert.notEqual(d.reason, 'no-eligible-match');
});

test('worker matching a single card has no match blocker', () => {
  const d = diagnosePoolNoProposal([poolCard('A')], state([worker('w1')]));
  assert.deepEqual(d.workers[0].blockers, []);
});

test('quotaWatch and the pool both treat a card with an open Lime ask as waiting', () => {
  const asked = poolCard('X', { assignee: 'w1', humanQA: [{ q: 'ok?', askedAt: NOW }] });
  const answered = poolCard('Y', { assignee: 'w1', humanQA: [{ q: 'ok?', a: 'yes' }] });
  assert.equal(hasOpenAsk(asked), true);
  assert.equal(hasOpenAsk(answered), false);
  const pending = noProgressPendingWork('w1', [asked, answered], []);
  assert.deepEqual(pending && pending.taskIds, ['Y'], 'quotaWatch leaves out only the asked card');
  const poolOpen = (c) => diagnosePoolNoProposal([{ ...c, assignee: undefined }], state([worker('w1')])).todoCount > 0;
  assert.equal(poolOpen(asked), false, 'pool leaves out the asked card');
  assert.equal(poolOpen(answered), true, 'pool keeps the answered card');
});

test('a dismissed ask is not open for quotaWatch or the pool', () => {
  const dismissed = poolCard('D', { assignee: 'w1', humanQA: [{ q: 'ok?', dismissedAt: NOW }, null, 'junk'] });
  assert.equal(hasOpenAsk(dismissed), false);
  const pending = noProgressPendingWork('w1', [dismissed], []);
  assert.deepEqual(pending && pending.taskIds, ['D']);
  assert.equal(diagnosePoolNoProposal([{ ...dismissed, assignee: undefined }], state([worker('w1')])).todoCount, 1);
});

test('diagnosePoolNoProposal leaves out a todo card waiting on Lime', () => {
  const asked = poolCard('X', { humanQA: [{ q: 'ok?', askedAt: NOW }] });
  const d = diagnosePoolNoProposal([asked], state([worker('w1')]));
  assert.equal(d.todoCount, 0);
  assert.equal(d.reason, 'empty-queue');
  assert.equal(diagnosePoolNoProposal([poolCard('X')], state([worker('w1')])).todoCount, 1);
});
