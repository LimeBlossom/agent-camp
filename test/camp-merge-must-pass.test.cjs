'use strict';

// Card camp-mcp-server-electron-crash-r2: a red target excused 8 MCP load failures at the merge gate
// ("also failing on target"). A must-pass file's failure is a regression whatever the target says.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { suiteRegressions, MUST_PASS_TEST_FILES } = loadTs('src/main/campMergeSuite.ts');

const fail = (file, name, { mustPass = false } = {}) => ({
  key: JSON.stringify([file, [name]]), label: `${file}: ${name}`, comparable: true, mustPass
});

test('a failure the target already has is excused', () => {
  const base = [fail('test/other.test.cjs', 'flaky')];
  const cand = [fail('test/other.test.cjs', 'flaky')];
  assert.deepEqual(suiteRegressions(cand, base), []);
});

test('a new failure is a regression', () => {
  assert.equal(suiteRegressions([fail('test/other.test.cjs', 'new')], []).length, 1);
});

test('a must-pass failure is a regression even when the target has the same failure', () => {
  const name = 'built campMcpServer.js answers initialize + tools/list under Electron ELECTRON_RUN_AS_NODE=1';
  const file = 'test/camp-mcp-server-load.test.cjs';
  const base = [fail(file, name, { mustPass: true })];
  const cand = [fail(file, name, { mustPass: true })];
  assert.equal(suiteRegressions(cand, base).length, 1, 'the red base does not excuse the MCP server failure');
});

test('the MCP server load file and the graph guard are must-pass files', () => {
  assert.ok(MUST_PASS_TEST_FILES.has('test/camp-mcp-server-load.test.cjs'));
  assert.ok(MUST_PASS_TEST_FILES.has('test/camp-mcp-graph-no-electron.test.cjs'));
});
