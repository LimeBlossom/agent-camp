'use strict';

// A card waiting on Lime sits in Blocked, not Review; a failed merge review under a refused credit does not block an approved merge.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { cardColumn } = loadTs('src/shared/waitingOn.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

const base = { id: 'c1', status: 'todo', dependsOn: [] };

test('a Boss hold with an open Lime ask is Blocked', () => {
  const c = { ...base, review: { requestedAt: 'x' }, humanQA: [{ q: 'Merge it?', askedAt: 'x' }] };
  assert.equal(cardColumn(c, [c]), 'blocked');
});

test('a merge ask with its question open is Blocked', () => {
  const c = { ...base, approveAction: { q: 'Merge it?' }, humanQA: [{ q: 'Merge it?', askedAt: 'x' }] };
  assert.equal(cardColumn(c, [c]), 'blocked');
});

test('a hold whose asks are answered or dismissed stays in Review', () => {
  const c = { ...base, review: { requestedAt: 'x' }, humanQA: [{ q: 'a', a: 'good' }, { q: 'b', dismissedAt: 'x' }] };
  assert.equal(cardColumn(c, [c]), 'review');
});

function reviewer(refusal) {
  const stored = { reviews: [{ repo: '/r', head: 'h1', ok: false, at: 0, findings: 0, costUsd: 0, turns: 0 }] };
  return new MergeReviewer({
    repos: () => ['/r'], enabled: () => true, now: () => 0, git: () => '', runReview: async () => ({ ok: false, stdout: '' }),
    creditRefusal: () => refusal, notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), log: () => {},
    loadState: () => stored, saveState: () => {},
  });
}

test('a stored failed review is unavailable while the credit is refused, failed otherwise', () => {
  assert.equal(reviewer('exhausted').reviewStatus('/r', 'h1').state, 'unavailable');
  assert.equal(reviewer(null).reviewStatus('/r', 'h1').state, 'failed');
});
