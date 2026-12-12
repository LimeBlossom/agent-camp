'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { pickReviewer, reviewerProjectsOf, isReviewerRole, OFF_HOME_REVIEW_LOAD } = loadTs('src/shared/reviewReport.ts');

const agents = {
  sprig: { role: 'Code Reviewer (PokeCamp)', lastSeen: 1 },
  rowlet: { role: 'Code Reviewer', lastSeen: 2 }
};
const loads = (m) => (id) => m[id] ?? 0;

test('a reviewer role names its home projects; other roles are not reviewers', () => {
  assert.deepEqual(reviewerProjectsOf('Code Reviewer'), []);
  assert.deepEqual(reviewerProjectsOf('Code Reviewer (WWR, Vault)'), ['WWR', 'Vault']);
  assert.equal(reviewerProjectsOf('Reviewer'), null);
  assert.equal(isReviewerRole('Code Reviewer (PokeCamp)'), true);
  assert.equal(isReviewerRole('Code Reviewer, senior'), false);
});

test('a card goes to the reviewer whose role names its project, even when that one holds more cards', () => {
  assert.equal(pickReviewer(agents, { load: loads({ sprig: OFF_HOME_REVIEW_LOAD - 1, rowlet: 0 }), project: 'PokeCamp' }), 'sprig');
});

test('a project no role names goes to the reviewer with no named projects', () => {
  assert.equal(pickReviewer(agents, { load: loads({ sprig: 0, rowlet: 2 }), project: 'WWR' }), 'rowlet');
});

test('a home reviewer that falls OFF_HOME_REVIEW_LOAD cards behind shares its cards', () => {
  assert.equal(pickReviewer(agents, { load: loads({ sprig: OFF_HOME_REVIEW_LOAD + 1, rowlet: 0 }), project: 'PokeCamp' }), 'rowlet');
});

test('with its home reviewer OFF, a card still goes to a live reviewer', () => {
  assert.equal(pickReviewer(agents, { load: () => 0, off: (id) => id === 'sprig', project: 'PokeCamp' }), 'rowlet');
});

test('without a project, the least-loaded reviewer takes the card', () => {
  assert.equal(pickReviewer(agents, { load: loads({ sprig: 2, rowlet: 1 }) }), 'rowlet');
});

// Card lo54yf: the exact edge of the home-project bias, and its effect with three reviewers.
test('at exactly OFF_HOME_REVIEW_LOAD cards behind, the home and the off-home reviewer tie and the one seen longest ago takes it', () => {
  // sprig (home, lastSeen 1) cost 3; rowlet (off-home, lastSeen 2) cost 0 + 3 = 3: the tie goes to sprig.
  assert.equal(pickReviewer(agents, { load: loads({ sprig: OFF_HOME_REVIEW_LOAD, rowlet: 0 }), project: 'PokeCamp' }), 'sprig');
  // One card more and the off-home reviewer is cheaper.
  assert.equal(pickReviewer(agents, { load: loads({ sprig: OFF_HOME_REVIEW_LOAD + 1, rowlet: 0 }), project: 'PokeCamp' }), 'rowlet');
});

test('the bias is a fixed head start, not a ban: with two home reviewers the lighter home one wins, and an off-home one only beats both by the full margin', () => {
  const three = {
    sprig: { role: 'Code Reviewer (PokeCamp)', lastSeen: 1 },
    sprig2: { role: 'Code Reviewer (PokeCamp)', lastSeen: 2 },
    rowlet: { role: 'Code Reviewer', lastSeen: 3 }
  };
  assert.equal(pickReviewer(three, { load: loads({ sprig: 2, sprig2: 1, rowlet: 0 }), project: 'PokeCamp' }), 'sprig2');
  assert.equal(pickReviewer(three, { load: loads({ sprig: OFF_HOME_REVIEW_LOAD + 2, sprig2: OFF_HOME_REVIEW_LOAD + 1, rowlet: 0 }), project: 'PokeCamp' }), 'rowlet');
});
