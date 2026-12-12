'use strict';

/** Card task-20261207144828-2238: a card whose visual decision (images in the ask) was answered with anything but an
 *  approve stays approval-held until a later visual ask is approved. */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { needsLimeApproval } = loadTs('src/main/harnessFfMerge.ts');

const visual = (a, extra = {}) => ({ q: 'Which HUD?\n\n![a](/x/a.png)\n\n![b](/x/b.png)', a, answeredAt: '2026-12-07T13:25:00Z', ...extra });

test('visual ask answered with a rework is held on done', () => {
  assert.equal(needsLimeApproval({ status: 'doing', humanQA: [visual('neither, unlabeled, buttons broken')] }), true);
});

test('visual ask answered with a choice (not an approve) is held', () => {
  assert.equal(needsLimeApproval({ humanQA: [visual('A')] }), true);
});

test('a later visual ask that was approved releases the hold', () => {
  assert.equal(needsLimeApproval({ humanQA: [visual('neither'), visual('good')] }), false);
});

test('a later visual ask answered with another rework stays held', () => {
  assert.equal(needsLimeApproval({ humanQA: [visual('good'), visual('no, still broken')] }), true);
});

test('an approved visual ask merges', () => {
  assert.equal(needsLimeApproval({ humanQA: [visual('yes')] }), false);
});

test('a dismissed visual ask holds nothing; a text-only rework answer holds nothing', () => {
  assert.equal(needsLimeApproval({ humanQA: [visual('neither', { dismissedAt: '2026-12-07T14:00:00Z' })] }), false);
  assert.equal(needsLimeApproval({ humanQA: [{ q: 'Pick a name?', a: 'Bob' }] }), false);
});
