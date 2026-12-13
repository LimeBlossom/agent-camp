'use strict';
// A numbered step summary is not a finding. Findings come only from the structured block; prose alone is a reviewer error.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { parseReview } = loadTs('src/main/mergeReview.ts');
const wrap = (t) => `REVIEW_BEGIN\n${t}\nREVIEW_END`;
const SUMMARY = '1. **Tests:** done. Every step has a test.\n2. **Code:** done. Covered.\nVerdict: clean.';

test('step summary with no findings block yields zero findings and is flagged noBlock', () => {
  const p = parseReview(wrap(SUMMARY));
  assert.equal(p.findings, 0);
  assert.equal(p.items.length, 0);
  assert.equal(p.noBlock, true);
});

test('step summary beside an empty findings block stays zero findings', () => {
  const p = parseReview(wrap(SUMMARY + '\n```json\n{"findings":[]}\n```'));
  assert.equal(p.findings, 0);
  assert.equal(p.noBlock, false);
});

test('a real defect in the block still blocks', () => {
  const p = parseReview(wrap(SUMMARY + '\n```json\n{"findings":[{"severity":"blocking","text":"a.ts:1 breaks"}]}\n```'));
  assert.equal(p.findings, 1);
  assert.equal(p.items[0].severity, 'blocking');
});

test('the SDK structured line is authoritative over summary prose', () => {
  const p = parseReview(wrap(SUMMARY) + '\nREVIEW_FINDINGS {"findings":[]}');
  assert.equal(p.findings, 0);
  assert.equal(p.noBlock, false);
});

test('an empty review is not a noBlock', () => {
  assert.equal(parseReview('').noBlock, false);
});
