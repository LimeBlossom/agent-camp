'use strict';

// Card task-20261205184815-1956: the done-path suite and the merge preflight's node suite judge completion with
// one rule. Each way a run can fail to finish is named, so the refusal says what was missing.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { suiteIncompleteReason } = loadTs('src/main/suiteCompletion.ts');

test('a run with totals, a green exit and no failures is complete', () => {
  assert.equal(suiteIncompleteReason({ totals: { tests: 3, failed: 0 }, exitStatus: 0, failures: 0 }), null);
});

test('a red run with totals and a named failure is complete', () => {
  assert.equal(suiteIncompleteReason({ totals: { tests: 3, failed: 1 }, exitStatus: 1, failures: 1 }), null);
});

test('no plan line, zero tests, a timeout and a signal are each named', () => {
  assert.match(suiteIncompleteReason({ exitStatus: 0, failures: 0 }), /no plan line/);
  assert.match(suiteIncompleteReason({ totals: { tests: 0, failed: 0 }, exitStatus: 0, failures: 0 }), /zero tests ran/);
  assert.match(suiteIncompleteReason({ exitStatus: null, timedOut: true, failures: 0 }), /killed by the timeout/);
  assert.match(suiteIncompleteReason({ exitStatus: null, signal: 'SIGKILL', failures: 0 }), /killed by signal SIGKILL/);
});

test('green exit with a failed count or a failing test is not complete', () => {
  assert.match(suiteIncompleteReason({ totals: { tests: 3, failed: 1 }, exitStatus: 0, failures: 0 }), /exit 0 but/);
  assert.match(suiteIncompleteReason({ totals: { tests: 3, failed: 0 }, exitStatus: 0, failures: 2 }), /exit 0 but/);
});

test('a red exit with no failing test and no failed count is not complete', () => {
  assert.match(suiteIncompleteReason({ totals: { tests: 3, failed: 0 }, exitStatus: 1, failures: 0 }), /exit 1 with no failing test/);
});
