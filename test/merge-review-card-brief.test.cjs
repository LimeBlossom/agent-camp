'use strict';

// The merge reviewer reads the card, so a test that does not prove its step is caught in Camp's review
// rather than in a Boss send-back.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { reviewCardBrief } = loadTs('src/main/mergeReview.ts');

test('the brief names the card, its steps, the steps declared without a test, and the description', () => {
  const brief = reviewCardBrief({
    id: 'c1', title: 'Fix the queue', description: 'Fix:\n1. bound the job',
    steps: [{ title: 'tests', kind: 'code' }, { title: 'bound the job', kind: 'code' }],
    testsReady: { uncovered: [{ step: 2, why: 'a timeout only' }] }
  });
  assert.match(brief, /^# c1: Fix the queue/);
  assert.match(brief, /1\. tests \(code\)\n2\. bound the job \(code\)/);
  assert.match(brief, /step 2: a timeout only/);
  assert.match(brief, /## Description\nFix:\n1\. bound the job/);
});

test('no card, no brief', () => {
  assert.equal(reviewCardBrief(undefined), undefined);
  assert.equal(reviewCardBrief({ title: 'no id' }), undefined);
});

test('both review callers pass the brief, the job writes CARD.md, and the reviewer prompt reads it', () => {
  const root = path.join(__dirname, '..');
  const hive = fs.readFileSync(path.join(root, 'src/main/hive.ts'), 'utf8');
  assert.equal((hive.match(/reviewBranch\(\{[^}]*card: reviewCardBrief\(/g) || []).length, 2);
  assert.match(fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8'), /if \(job\.card\) writeFileSync\(join\(metadataDir, 'CARD\.md'\), job\.card\)/);
  assert.match(fs.readFileSync(path.join(root, 'resources/merge-review.mjs'), 'utf8'), /\.merge-review\/CARD\.md/);
});
