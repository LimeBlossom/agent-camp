'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { reviewReportShape, reviewReportError, parseReviewReport } = loadTs('src/shared/reviewReport.ts');
const { cardSteps } = loadTs('src/shared/cardSteps.ts');

const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'fixture' };
const accept = (coverage) => ({ card: 'c', head: 'h', verdict: 'accept', fixes: [], escalate: false, coverage, tokens: TOKENS });

test('the review card names every step an accept must cover, by number and title, for a card with no steps list', () => {
  const steps = cardSteps({ kind: 'code' });
  assert.ok(steps.length >= 1);
  const shape = reviewReportShape('rv1', 'c', steps);
  steps.forEach((s, i) => assert.ok(shape.includes(`${i + 1} "${s.title}"`), shape));
});

test('the review card says every tokens field must be non-empty', () => {
  assert.match(reviewReportShape('rv1', 'c', [{ title: 'work' }]), /all five non-empty/);
});

test('an accept missing several steps is told all of them in one refusal', () => {
  assert.equal(reviewReportError(accept([]), { steps: 2 }), 'an accept needs coverage evidence for steps 1, 2 of 2');
  assert.equal(reviewReportError(accept([{ step: 1, evidence: 'x' }]), { steps: 3 }), 'an accept needs coverage evidence for steps 2, 3 of 3');
  assert.equal(reviewReportError(accept([{ step: 1, evidence: 'x' }]), { steps: 2 }), 'an accept needs coverage evidence for step 2 of 2');
  assert.equal(reviewReportError(accept([{ step: 1, evidence: 'x' }, { step: 2, evidence: 'y' }]), { steps: 2 }), undefined);
});

test('a stepless code card has two steps and an accept keyed by numeric strings covers them', () => {
  const n = cardSteps({ kind: 'code' }).length;
  assert.equal(n, 2);
  const cov = Array.from({ length: n }, (_, i) => ({ step: String(i + 1), evidence: 'x' }));
  assert.equal(reviewReportError(accept(cov), { steps: n }), undefined);
});

test('a leftover needs a title and a scenario; "none" and a bare string are refused', () => {
  const withLeft = (leftovers) => ({ ...accept([{ step: 1, evidence: 'x' }]), leftovers });
  const ok = { title: 'Crash on empty save', scenario: 'loading an empty save file throws' };
  assert.equal(reviewReportError(withLeft([ok]), { steps: 1 }), undefined);
  assert.equal(reviewReportError(withLeft([]), { steps: 1 }), undefined);
  assert.match(reviewReportError(withLeft(['Tidy the loader']), { steps: 1 }), /title and a scenario/);
  assert.match(reviewReportError(withLeft([{ title: 'Tidy' }]), { steps: 1 }), /title and a scenario/);
  assert.match(reviewReportError(withLeft([{ title: 'Tidy', scenario: '  ' }]), { steps: 1 }), /title and a scenario/);
  assert.match(reviewReportError(withLeft([{ title: 'none', scenario: 'nothing' }]), { steps: 1 }), /use \[\] for none/);
  const parsed = parseReviewReport({ review: withLeft([{ title: ' A ', scenario: ' B ' }]) }, { steps: 1 });
  assert.deepEqual(parsed.report.leftovers, [{ title: 'A', scenario: 'B' }]);
});

test('the review card states the leftover bar', () => {
  const shape = reviewReportShape('rv1', 'c', [{ title: 'work' }]);
  assert.match(shape, /"leftovers": \[\{"title", "scenario"\}\]/);
  assert.match(shape, /neither a leftover nor a send-back reason/);
});

test('coverage labelled by name only is credited by list position (decision loegpq: real verdicts do this)', () => {
  const named = [{ step: 'FireBoltCapture: reset', evidence: 'x' }, { step: 'ReplayRenderer: reset', evidence: 'y' }];
  assert.equal(reviewReportError(accept(named), { steps: 2 }), undefined);
  assert.equal(reviewReportError(accept(named), { steps: 3 }), 'an accept needs coverage evidence for step 3 of 3');
  assert.equal(reviewReportError(accept([{ step: 'a', evidence: '' }, { step: 'b', evidence: 'y' }]), { steps: 2 }), 'an accept needs coverage evidence for step 1 of 2');
});

test('an unnumbered coverage label counts among the unnumbered entries, so a numbered entry ahead of it does not shift it', () => {
  const cov = [{ step: '2 tests: unit', evidence: 'x' }, { step: 'implement: wiring', evidence: 'y' }];
  assert.equal(reviewReportError(accept(cov), { steps: 2 }), undefined);
  const parsed = parseReviewReport({ review: accept(cov) }, { steps: 2 });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.report.coverage.map((c) => c.step), [2, 1]);
});

test('a numbered entry ahead of an unnumbered one still leaves an uncovered step refused', () => {
  const cov = [{ step: '1 tests', evidence: 'x' }, { step: 'implement: wiring', evidence: 'y' }];
  assert.equal(reviewReportError(accept(cov), { steps: 2 }), 'an accept needs coverage evidence for step 2 of 2');
});
