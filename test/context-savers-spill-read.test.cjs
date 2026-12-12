'use strict';

// Card task-20261209181621-logbjx: an unranged Read of a spill file gets a line limit.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { capSpillRead, SPILL_READ_LIMIT_LINES } = loadTs('src/main/contextSavers.ts');
const spill = '/tmp/pad/camp-tool-output/toolu_1-stdout.txt';

test('an unranged Read of a spill file gets a limit', () => {
  const r = capSpillRead({ tool_name: 'Read', tool_input: { file_path: spill } });
  assert.deepEqual(r.updatedInput, { file_path: spill, limit: SPILL_READ_LIMIT_LINES });
  assert.match(r.additionalContext, /offset and limit/);
});

test('a ranged Read, other paths and other tools pass untouched', () => {
  assert.equal(capSpillRead({ tool_name: 'Read', tool_input: { file_path: spill, offset: 100 } }), null);
  assert.equal(capSpillRead({ tool_name: 'Read', tool_input: { file_path: spill, limit: 500 } }), null);
  assert.equal(capSpillRead({ tool_name: 'Read', tool_input: { file_path: '/tmp/pad/camp-tool-outputs/x.txt' } }), null);
  assert.equal(capSpillRead({ tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' } }), null);
  assert.equal(capSpillRead({ tool_name: 'Bash', tool_input: { file_path: spill } }), null);
  assert.equal(capSpillRead({ tool_name: 'Read' }), null);
});
