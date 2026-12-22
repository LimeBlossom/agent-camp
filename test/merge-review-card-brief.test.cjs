'use strict';

// The merge reviewer reads the card, so a test that does not prove its step is caught in Camp's review
// rather than in a Boss send-back.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');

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

test('every review caller passes the brief, the job writes CARD.md, and the reviewer prompt reads it', () => {
  const root = path.join(__dirname, '..');
  const hive = hiveSource();
  // The unrunnable-review retry and card 3961's held merge ask add callers; every caller passes the card brief.
  const calls = (hive.match(/reviewBranch\(\{/g) || []).length;
  assert.ok(calls >= 3);
  assert.equal((hive.match(/reviewBranch\(\{[^}]*card: reviewCardBrief\(/g) || []).length, calls);
  assert.match(indexSource(), /if \(job\.card\) writeFileSync\(join\(metadataDir, 'CARD\.md'\), job\.card\)/);
  assert.match(fs.readFileSync(path.join(root, 'resources/merge-review.mjs'), 'utf8'), /\.merge-review\/CARD\.md/);
});

test('the merge-review prompt states the deflake bar: no parent proof is non-blocking, weakened assertions and fixed sleeps block', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'resources/merge-review.mjs'), 'utf8');
  assert.match(src, /Deflake bar: when the CARD\.md id or title starts with "deflake"/);
  assert.match(src, /forced-delay or stress repro that fails on the parent/);
  assert.match(src, /named race replaced by a deterministic wait/);
  assert.match(src, /natural flake shows on the parent[^']*"non-blocking" finding at most, never "blocking"/);
  assert.match(src, /Still "blocking" on a deflake card: weakened or skipped assertions, or a new fixed sleep/);
});
