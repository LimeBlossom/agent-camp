'use strict';

// Card task-20261205212100-1981 #5: the stop guard's test-failure reading is judged per clause, and an uncounted failure counts.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { replyReportsTestFailure } = loadTs('src/main/bossStopGuard.ts');

test('a fix word on another count does not cancel a failure', () => {
  assert.equal(replyReportsTestFailure('3 failed; 2 others fixed'), true);
});

test('a failure with its own fix clause or word is resolved', () => {
  assert.equal(replyReportsTestFailure('3 failed, now fixed'), false);
  assert.equal(replyReportsTestFailure('2 tests failed earlier but resolved'), false);
});

test('a failure stated without a count is reported', () => {
  assert.equal(replyReportsTestFailure('The tests are failing on the broker suite.'), true);
  assert.equal(replyReportsTestFailure('suite still red'), true);
});

test('no failure is not a failure', () => {
  assert.equal(replyReportsTestFailure('no tests failing, 0 failed'), false);
  assert.equal(replyReportsTestFailure('all green, 12 passed'), false);
});
