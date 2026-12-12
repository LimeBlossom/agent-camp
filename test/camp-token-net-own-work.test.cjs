'use strict';

// "net" compares Camp's running cost after the merge with before it; the cost of doing the card never counts.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { tokensError, TOKENS_SHAPE, TOKEN_NET_RULE } = loadTs('src/shared/closeFields.ts');

const higher = (reason, adds = 'nothing at runtime') => ({ net: 'higher', adds, removes: 'nothing', payer: 'worker', reason });

test('the shape text states what net compares', () => {
  assert.match(TOKEN_NET_RULE, /after the merge/);
  assert.match(TOKEN_NET_RULE, /never counts/);
  assert.ok(TOKENS_SHAPE.includes(TOKEN_NET_RULE));
});

test('higher is not judged on reason wording: a runtime reason that mentions the task is accepted', () => {
  assert.equal(tokensError(higher('adds one wake on the task per merge', 'one wake per merge')), undefined);
});

test('higher with a runtime reason is accepted', () => {
  assert.equal(tokensError(higher('one extra SDK wake per run after the merge', 'one wake per run')), undefined);
});

test('same and lower are never judged on wording', () => {
  assert.equal(tokensError({ ...higher('the turns spent doing this card'), net: 'same' }), undefined);
});
