'use strict';

// A fleet row with no live session process must not read '| active |' on the floor tool
// (repro 2026-12-05: spawn-refused agents with no process listed active).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { floorSummary } = loadTs('src/main/campTools.ts');

function floorLine(row, t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-floor-noproc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ agents: [{ id: 'bulba', name: 'Bulba', dormant: false, breaker: 'healthy', inboxBacklog: 0, ...row }] }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
  return floorSummary({ hiveRoot: root }).summary.split('\n').find((l) => l.includes('[bulba]'));
}

test('an awake agent with no live process shows no process, not active', (t) => {
  const line = floorLine({ hasProcess: false }, t);
  assert.match(line, /no process/);
  assert.doesNotMatch(line, /\bactive\b/);
});

test('an awake agent with a live process still shows its status', (t) => {
  assert.match(floorLine({ hasProcess: true, status: 'active' }, t), /\| active/);
});

test('a dormant agent stays dormant, and a row without the field is unchanged', (t) => {
  assert.match(floorLine({ hasProcess: false, dormant: true }, t), /\| dormant/);
  assert.match(floorLine({}, t), /\| active/);
});
