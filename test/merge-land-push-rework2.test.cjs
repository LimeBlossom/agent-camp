'use strict';

/** Card 2232 rework 2: the merge tool's failed push with no ASK ME inputs is loud. The merge routes are driven in test/approved-merge.test.cjs. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const camp = fs.readFileSync('src/main/campTools.ts', 'utf8');

test('merge tool: a failed push without card, hiveRoot or outbox reports askError', () => {
  assert.match(camp, /else if \(pushed\.push === 'failed'\)[\s\S]{0,300}askError = /);
});
