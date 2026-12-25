'use strict';

// Card 2193: the worker testsReady text no longer says Lime is asked, and the pool shares isTestsOnlyRole.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { taskPatchHowTo } = loadTs('src/main/taskPatch.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

test('taskPatchHowTo does not say the checkpoint asks Lime and has no stray comma', () => {
  const text = taskPatchHowTo();
  assert.doesNotMatch(text, /(?<!nothing )asks Lime/);
  assert.doesNotMatch(text, /,\s*}/);
});

test('poolAssignment uses isTestsOnlyRole, not its own regex', () => {
  const src = fs.readFileSync('src/main/poolAssignment.ts', 'utf8');
  assert.match(src, /isTestsOnlyRole/);
  assert.doesNotMatch(src, /unit test/i);
  assert.equal(typeof planPoolClaim, 'function');
});
