'use strict';
const test = require('node:test');
const assert = require('node:assert');
const sets = require('../tools/suite-sets.cjs');

test('suite sets: a unit-listed file touches no disk, process, git or real time', () => {
  assert.deepStrictEqual(sets.check(), []);
});

test('suite sets: every test file is in exactly one set', () => {
  const s = sets.sets();
  assert.strictEqual(s.unit.length + s.integration.length, sets.testFiles().length);
  assert.deepStrictEqual(s.unit.filter((f) => s.integration.includes(f)), []);
});

test('suite sets: the scan names what a file reaches for', () => {
  assert.deepStrictEqual(sets.reasons("const fs = require('node:fs');"), ['disk']);
  assert.deepStrictEqual(sets.reasons("require('node:child_process').spawn('x')"), ['process']);
  assert.deepStrictEqual(sets.reasons('await new Promise((r) => setTimeout(r, 50));'), ['time']);
  assert.deepStrictEqual(sets.reasons('const x = fakeClock.advance(5);'), []);
});
