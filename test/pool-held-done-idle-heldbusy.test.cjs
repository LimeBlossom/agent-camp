'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim, diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-07T01:00:00Z';
const doing = (extra = {}) => ({ id: 'd1', title: 'd1', status: 'doing', assignee: 'bulba', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code', ...extra });
const queued = { id: 'q2', title: 'q2', status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', assignment: 'pool', kind: 'code' };
const worker = { id: 'bulba', dormant: false, restorable: true, live: true, idle: true, startInFlight: false, onHold: false, quotaHeld: false, wakingMail: false, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'], needs: [] };

const HELD = {
  'Camp merge gate (verifying)': { verifying: { branch: 'b', since: NOW } },
  'Boss review': { review: { requestedAt: NOW } },
  'merge ask (approveAction)': { approveAction: { kind: 'merge' } }
};

for (const [name, held] of Object.entries(HELD)) {
  test(`a worker whose only doing card is a done held on ${name} is eligible`, () => {
    const cards = [doing(held), queued];
    const plan = planPoolClaim(cards, { workers: [worker] });
    assert.equal(plan && plan.assignee, 'bulba');
    assert.equal(diagnosePoolNoProposal(cards, { workers: [worker] }).workers[0].busyCards, false);
  });
}

test('a worker with a live doing card is not eligible', () => {
  const cards = [doing(), queued];
  assert.equal(planPoolClaim(cards, { workers: [worker] }), null);
  assert.equal(diagnosePoolNoProposal(cards, { workers: [worker] }).workers[0].busyCards, true);
});

test('a held-done card plus a live doing card still blocks the worker', () => {
  const cards = [doing(HELD['Boss review']), doing({ id: 'd2' }), queued];
  assert.equal(planPoolClaim(cards, { workers: [worker] }), null);
});
