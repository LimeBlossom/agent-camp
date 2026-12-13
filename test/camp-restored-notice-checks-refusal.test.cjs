'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { restoredNoticeDue } = loadTs('src/shared/limitHold.ts');

test('notice is due when the agent still runs the limited engine and nothing refuses it', () => {
  assert.equal(restoredNoticeDue({ engine: 'agy' }, { engine: 'agy', refused: false }), true);
});

test('no notice when a refusal for the current entry still stands', () => {
  assert.equal(restoredNoticeDue({ engine: 'agy' }, { engine: 'agy', refused: true }), false);
});

test('no notice when the agent has moved to another engine', () => {
  assert.equal(restoredNoticeDue({ engine: 'agy' }, { engine: 'claude', refused: false }), false);
});

test('no notice when the agent is not on the roster or its engine is unknown', () => {
  assert.equal(restoredNoticeDue({ engine: 'agy' }, undefined), false);
  assert.equal(restoredNoticeDue({ engine: 'agy' }, { engine: undefined, refused: false }), false);
});

test('both production send sites gate the resume text on restoredNoticeDue', () => {
  const lines = indexSource().split('\n');
  const at = lines.map((l, i) => (l.includes("send('hive:limitResume'") ? i : -1)).filter((i) => i >= 0);
  assert.equal(at.length, 2);
  for (const i of at) assert.match(lines.slice(Math.max(0, i - 3), i).join('\n'), /restoredNoticeDue\(/);
});
