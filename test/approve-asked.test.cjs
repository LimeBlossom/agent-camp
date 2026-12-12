'use strict';

// One predicate gates both askRelay (refuse) and routeHumanAnswer (record): exact question text only.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { approveAsked, askedApproveAction, askedTokens } = loadTs('src/shared/approveAsked.ts');

test('approveAction matches only its own question text', () => {
  const card = { approveAction: { q: 'Merge?' } };
  assert.equal(approveAsked(card, 'Merge?'), true);
  assert.equal(approveAsked(card, 'Merge? '), false);
  assert.equal(askedApproveAction(card, 'Merge?').q, 'Merge?');
});

test('tokensAsk entry matches by question text; a plain entry does not', () => {
  const card = { humanQA: [{ q: 'Spend?', tokensAsk: true }, { q: 'Pick', tokensAsk: false }] };
  assert.equal(approveAsked(card, 'Spend?'), true);
  assert.equal(askedTokens(card, 'Pick'), false);
  assert.equal(approveAsked(card, 'Pick'), false);
});

test('missing card or malformed fields are not asks', () => {
  assert.equal(approveAsked(undefined, 'x'), false);
  assert.equal(approveAsked({ approveAction: 'x', humanQA: 'y' }, 'x'), false);
});
