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
  assert.match(r.additionalContext, /offset and a limit/);
});

test('an offset-only, oversized or non-numeric limit Read is capped, a small limit passes', () => {
  const cap = (i) => capSpillRead({ tool_name: 'Read', tool_input: { file_path: spill, ...i } });
  assert.deepEqual(cap({ offset: 1 }).updatedInput, { file_path: spill, offset: 1, limit: SPILL_READ_LIMIT_LINES });
  assert.deepEqual(cap({ offset: 1 }).updatedInput.offset, 1);
  assert.equal(cap({ limit: 500 }).updatedInput.limit, SPILL_READ_LIMIT_LINES);
  assert.equal(cap({ limit: '500' }).updatedInput.limit, SPILL_READ_LIMIT_LINES);
  assert.equal(cap({ limit: null }).updatedInput.limit, SPILL_READ_LIMIT_LINES);
  assert.equal(cap({ limit: 'abc' }).updatedInput.limit, SPILL_READ_LIMIT_LINES);
  assert.match(cap({ offset: 100 }).additionalContext, /next/);
  assert.equal(cap({ offset: 100, limit: 20 }), null);
  assert.equal(cap({ limit: '60' }), null);
});

test('other paths and other tools pass untouched', () => {
  assert.equal(capSpillRead({ tool_name: 'Read', tool_input: { file_path: '/tmp/pad/camp-tool-outputs/x.txt' } }), null);
  assert.equal(capSpillRead({ tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' } }), null);
  assert.equal(capSpillRead({ tool_name: 'Bash', tool_input: { file_path: spill } }), null);
  assert.equal(capSpillRead({ tool_name: 'Read' }), null);
});
