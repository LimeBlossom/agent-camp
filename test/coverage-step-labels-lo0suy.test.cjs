'use strict';

// Card lo0suy: the close path (closeFields.coverageError) and the reviewer's accept (reviewReport) read a coverage
// step the same way. A label opening with a step number counts as that step, a name-only label counts by its
// position in the list, and a malformed key (' 2 ', '1.5', '0x1', '0', '-1', '') counts for neither.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { coverageError } = loadTs('src/shared/closeFields.ts');
const { reviewReportError, parseReviewReport } = loadTs('src/shared/reviewReport.ts');

const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'fixture' };
const accept = (coverage) => ({ card: 'c', head: 'h', verdict: 'accept', fixes: [], escalate: false, coverage, tokens: TOKENS });
const cov = (...steps) => steps.map((step, i) => ({ step, evidence: `e${i}` }));

test('a close credits a label that opens with its step number', () => {
  assert.equal(coverageError(cov('1 tests', '2 code: implement'), 2), undefined);
  assert.equal(coverageError(cov('1. tests', '2: implement'), 2), undefined);
  assert.match(coverageError(cov('1 tests'), 2), /step 2/);
});

test('a close credits name-only labels by their position, as the reviewer does', () => {
  assert.equal(coverageError(cov('implement: wiring', 'tests: unit'), 2), undefined);
  assert.match(coverageError(cov('implement: wiring'), 2), /step 2/);
});

test('a malformed step key is refused on both paths', () => {
  for (const bad of ['1.5', '', ' 2 ', '0x1', '0', '-1']) {
    assert.match(coverageError(cov(bad), 1), /integer step/, `close: ${JSON.stringify(bad)}`);
    assert.notEqual(reviewReportError(accept(cov(bad)), { steps: 1 }), undefined, `reviewer: ${JSON.stringify(bad)}`);
  }
});

test('the reviewer and the close agree on every step form', () => {
  const cases = [
    [[1, 2], 2], [['1', '2'], 2], [['1 tests', '2 code'], 2], [['implement: wiring', 'tests: unit'], 2],
    [['tests: unit'], 2], [['1 tests'], 2], [[' 2 '], 2], [['1.5'], 1], [['0x1'], 1], [['-1'], 1], [[''], 1], [['0'], 1],
    [['2 code', 'tests: unit'], 2], [[1.5], 1], [['1', '2', ' 3 '], 2], [['1', '1.5', '2'], 2], [['1', '2', ''], 2],
  ];
  for (const [steps, n] of cases) {
    const c = cov(...steps);
    const close = coverageError(c, n) === undefined;
    const review = reviewReportError(accept(c), { steps: n }) === undefined;
    assert.equal(review, close, `${JSON.stringify(steps)} of ${n}: reviewer ${review ? 'accepts' : 'refuses'}, close ${close ? 'accepts' : 'refuses'}`);
  }
});

test('a parsed accept carries coverage the close path takes', () => {
  const parsed = parseReviewReport({ review: accept(cov('implement: wiring', '2 tests')) }, { steps: 2 });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.report.coverage.map((c) => c.step), [1, 2]);
  assert.equal(coverageError(parsed.report.coverage, 2), undefined);
});
