'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim, diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-11T12:00:00Z';
const PROJECT = 'Pilot project';
const pool = (id, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium',
  createdAt: NOW, project: PROJECT, assignment: 'pool', ...extra
});
const worker = { id: 'ada', dormant: true, restorable: true, role: 'Developer', kinds: ['code', 'research'], projects: [PROJECT] };
const pick = (cards) => {
  const m = planPoolClaim(cards, { workers: [worker] });
  return m ? [m.cardId, m.assignee] : null;
};

test('a pool card with no kind is code work and goes to a code worker', () => {
  assert.deepEqual(pick([pool('plain')]), ['plain', 'ada']);
});

test('a kindless pool card past its tests step is still code work', () => {
  assert.deepEqual(pick([pool('later', { stepsDone: [{ step: 1 }] })]), ['later', 'ada']);
});


test('the stall diagnosis does not report noSingleCardMatch for a kindless card a worker fits', () => {
  const d = diagnosePoolNoProposal([pool('plain')], { workers: [worker] }, { probeLaunch: false });
  assert.ok(!d.workers[0].blockers.includes('noSingleCardMatch'), d.workers[0].blockers.join(','));
});
