'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { claudePacerVerdict, PACER_WEEK_MS, PACER_DEFAULT_MARGIN_POINTS } = loadTs('src/shared/claudePacer.ts');

const NOW = Date.parse('2026-12-12T23:00:00Z');
const DAY = 24 * 60 * 60_000;
// One day into the week: an even spend allows 100/7 percent plus the margin.
const oneDayIn = (percent) => ({ percent, resetsAtMs: NOW + PACER_WEEK_MS - DAY });

test('holds when the weekly meter runs ahead of an even spend plus the margin', () => {
  const v = claudePacerVerdict(oneDayIn(30), NOW);
  assert.equal(v.hold, true);
  assert.ok(Math.abs(v.allowedPercent - (100 / 7 + PACER_DEFAULT_MARGIN_POINTS)) < 1e-9);
  assert.match(v.reason, /30% is ahead of pace/);
});

test('does not hold at or under pace', () => {
  assert.equal(claudePacerVerdict(oneDayIn(15), NOW).hold, false);
  assert.equal(claudePacerVerdict({ percent: 90, resetsAtMs: NOW + DAY / 2 }, NOW).hold, false);
});

test('enabled false turns it off whatever the meter says', () => {
  assert.equal(claudePacerVerdict(oneDayIn(99), NOW, { enabled: false }).hold, false);
});

test('marginPoints widens or narrows the allowance; a bad margin falls back to the default', () => {
  assert.equal(claudePacerVerdict(oneDayIn(30), NOW, { marginPoints: 20 }).hold, false);
  assert.equal(claudePacerVerdict(oneDayIn(16), NOW, { marginPoints: 0 }).hold, true);
  assert.ok(Math.abs(claudePacerVerdict(oneDayIn(30), NOW, { marginPoints: -3 }).allowedPercent - (100 / 7 + PACER_DEFAULT_MARGIN_POINTS)) < 1e-9);
});

test('no reading, no reset time, or a window past its reset never holds', () => {
  assert.equal(claudePacerVerdict(undefined, NOW).hold, false);
  assert.equal(claudePacerVerdict({ percent: 99 }, NOW).hold, false);
  assert.equal(claudePacerVerdict({ percent: 99, resetsAtMs: NOW - 1 }, NOW).hold, false);
});
