'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { settleSavedProject, boardProjectCounts } = loadTs('src/shared/tasksFilter.ts');

const REAL = ['PokeCamp', 'WWR'];

test('a saved "Other" or title-word project is dropped once the real list has loaded', () => {
  assert.equal(settleSavedProject('Other', REAL), null);
  assert.equal(settleSavedProject('Fix', REAL), null);
});

test('a saved real project is kept, even with no cards (its chip shows count 0)', () => {
  assert.equal(settleSavedProject('WWR', REAL), 'WWR');
});

test('nothing is dropped before the real list loads, and no saved project stays null', () => {
  assert.equal(settleSavedProject('WWR', []), 'WWR');
  assert.equal(settleSavedProject(null, REAL), null);
});

test('chips are only real projects, never title words', () => {
  const cards = [
    { project: 'WWR', title: 'Fix: lobby' }, { project: 'WWR', title: 'Fix: timer' },
    { project: 'Other', title: 'Fix: misc' }, { title: 'Tie: balloon' }
  ];
  assert.deepEqual(boardProjectCounts(cards, REAL), [{ project: 'WWR', count: 2 }]);
});
