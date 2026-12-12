'use strict';

// Card lob4ja: card note writers share one joinNote helper.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { joinNote } = loadTs('src/main/taskPatch.ts');

test('joinNote appends a line after existing text notes', () => {
  assert.equal(joinNote('a', 'b'), 'a\nb');
});

test('joinNote starts over when prior notes are empty or absent, and leaves other shapes alone', () => {
  assert.equal(joinNote('', 'b'), 'b');
  assert.equal(joinNote(undefined, 'b'), 'b');
  assert.equal(joinNote(5, 'b'), undefined);
});
