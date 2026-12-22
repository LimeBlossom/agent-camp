'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim, diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');
const { poolWorkError } = loadTs('src/shared/poolCard.ts');

const NOW = '2026-12-21T09:00:00Z';
const PROJECT = 'PokeCamp';
const STEPS = [{ title: 'design', kind: 'design' }, { title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }];
const pool = (id, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'high',
  createdAt: NOW, project: PROJECT, assignment: 'pool', steps: STEPS, ...extra
});
const worker = { id: 'ada', dormant: true, restorable: true, role: 'Developer', kinds: ['code', 'research'], projects: [PROJECT] };
const pick = (cards) => {
  const m = planPoolClaim(cards, { workers: [worker] });
  return m ? [m.cardId, m.assignee] : null;
};

test('a pool card with a design step is accepted into the pool', () => {
  assert.equal(poolWorkError(pool('d')), undefined);
});

test('a code worker claims a pool card on its design step', () => {
  assert.deepEqual(pick([pool('d')]), ['d', 'ada']);
});

test('a code worker claims a pool card past its design step', () => {
  assert.deepEqual(pick([pool('d', { stepsDone: [{ step: 1, kind: 'design' }] })]), ['d', 'ada']);
});

test('a research-only worker does not claim a design and code card', () => {
  const m = planPoolClaim([pool('d')], { workers: [{ ...worker, kinds: ['research'] }] });
  assert.equal(m, null);
});

test('the stall diagnosis reports no kindsMismatch for a design-step card a code worker fits', () => {
  const d = diagnosePoolNoProposal([pool('d', { stepsDone: [{ step: 1, kind: 'design' }] })], { workers: [worker] }, { probeLaunch: false });
  assert.ok(!d.workers[0].blockers.includes('kindsMismatch'), d.workers[0].blockers.join(','));
});
