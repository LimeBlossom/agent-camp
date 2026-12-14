'use strict';

// The reviewer's report shape listed a bare "real" verdict, which reviewVerdictRules refuses: 34 reports were
// refused on 12-13 for it. Every form the shape names must pass the rule the harness applies.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { verdictRefusal } = require('../src/main/reviewVerdictRules.cjs');

const { REPORT_VERDICT_FORMS, reviewReportShape } = loadTs('src/shared/reviewReport.ts');

test('every verdict form the report shape names is one the harness accepts', () => {
  for (const form of REPORT_VERDICT_FORMS) {
    const value = JSON.parse(form.replace(/<[^>]+>/g, 'x'));
    assert.equal(verdictRefusal('abc1234#1', value), undefined, form);
  }
});

test('the report shape carries those forms and no bare "real"', () => {
  const shape = reviewReportShape('rv1', 'c1', [{ title: 'build' }]);
  for (const form of REPORT_VERDICT_FORMS) assert.ok(shape.includes(form), form);
  assert.ok(!/"real" \|/.test(shape));
  assert.notEqual(verdictRefusal('abc1234#1', 'real'), undefined, 'a bare real is refused, so it must not be offered');
});
