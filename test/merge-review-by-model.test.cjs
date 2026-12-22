'use strict';

// tools/merge-review-by-model.cjs: merge-review findings per authoring model and per day from log.jsonl.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { summarise, report } = require('../tools/merge-review-by-model.cjs');

const DAY_1 = '2026-12-04';
const DAY_2 = '2026-12-05';
const iso = (day, time) => Date.parse(day + 'T' + time + 'Z');

const FIXTURE = [
  { kind: 'merge-review', ok: true, findings: 2, model: 'claude-opus-5-5', ts: iso(DAY_1, '10:00:00') },
  { kind: 'merge-review', ok: true, findings: 0, model: 'claude-sonnet-5-6', ts: iso(DAY_1, '11:00:00') },
  { kind: 'merge-review', ok: true, findings: 3, model: 'claude-opus-5-5', ts: iso(DAY_2, '09:00:00') },
  // Epoch seconds in "at", not milliseconds in "ts".
  { kind: 'merge-review', ok: true, findings: 1, model: 'claude-sonnet-5-6', at: iso(DAY_2, '09:30:00') / 1000 },
  // Pre-author-field row: no model, so it lands in the (unknown) bucket.
  { kind: 'merge-review', ok: true, findings: 4, ts: iso(DAY_1, '12:00:00') },
  // No timestamp at all: counted by model, dated (no date).
  { kind: 'merge-review', ok: true, findings: '2', model: 'claude-opus-5-5' },
  // Skipped: a failed review, another kind, and a line that is not JSON.
  { kind: 'merge-review', ok: false, findings: 9, model: 'claude-opus-5-5', ts: iso(DAY_1, '13:00:00') },
  { kind: 'other', ok: true, findings: 5, model: 'claude-opus-5-5', ts: iso(DAY_1, '14:00:00') },
];
const FIXTURE_TEXT = FIXTURE.map((row) => JSON.stringify(row)).join('\n') + '\nnot json\n';

test('per-model totals count only successful merge-review rows, with the (unknown) bucket for old rows', () => {
  const { byModel } = summarise(FIXTURE_TEXT);
  assert.deepEqual(byModel, {
    '(unknown)': { reviews: 1, findings: 4 },
    'claude-opus-5-5': { reviews: 3, findings: 7 },
    'claude-sonnet-5-6': { reviews: 2, findings: 1 },
  });
});

test('per-day totals split by day and model, honouring seconds and milliseconds timestamps', () => {
  const { byDay } = summarise(FIXTURE_TEXT);
  assert.deepEqual(byDay, {
    [DAY_1 + ' claude-opus-5-5']: { reviews: 1, findings: 2 },
    [DAY_1 + ' claude-sonnet-5-6']: { reviews: 1, findings: 0 },
    [DAY_1 + ' (unknown)']: { reviews: 1, findings: 4 },
    [DAY_2 + ' claude-opus-5-5']: { reviews: 1, findings: 3 },
    [DAY_2 + ' claude-sonnet-5-6']: { reviews: 1, findings: 1 },
    '(no date) claude-opus-5-5': { reviews: 1, findings: 2 },
  });
});

test('an empty log yields empty tables and a report with no rows', () => {
  assert.deepEqual(summarise(''), { byModel: {}, byDay: {} });
  assert.equal(report(''), 'By model\nBy day and model\n');
});

test('the CLI prints the per-model and per-day tables for a log file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-review-by-model-'));
  try {
    const logPath = path.join(dir, 'log.jsonl');
    fs.writeFileSync(logPath, FIXTURE_TEXT);
    const script = path.join(__dirname, '..', 'tools', 'merge-review-by-model.cjs');
    const out = execFileSync(process.execPath, [script, logPath], { encoding: 'utf8' });
    assert.equal(out, report(FIXTURE_TEXT));
    assert.match(out, /^By model\n {2}\(unknown\) +1 reviews +4 findings 4\.00\/merge\n/);
    assert.match(out, /claude-opus-5-5 +3 reviews +7 findings 2\.33\/merge/);
    assert.match(out, /claude-sonnet-5-6 +2 reviews +1 findings 0\.50\/merge/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
