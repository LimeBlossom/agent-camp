'use strict';

// Card 1485: a small done skips the Code Reviewer card. sizeSkip.ts is the pure half: it parses the done's
// `git diff --numstat --summary --no-renames base head` and judges the diff and the card against the threshold.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { SIZE_SKIP_MAX_LINES, SIZE_SKIP_MAX_FILES, parseNumstat, sizeSkipVerdict } = loadTs('src/shared/sizeSkip.ts');

const CARD = { id: 'c', status: 'doing', assignee: 'w1', project: 'PokeCamp' };
const CTX = { sender: 'w1', limeApproval: false, owed: 0 };
const diff = (lines, files, extra = {}) => ({ lines, files, binary: false, summary: [], ...extra });
const verdict = (d, card = {}, ctx = {}) => sizeSkipVerdict({ ...CARD, ...card }, d, { ...CTX, ...ctx });

test('the threshold is 30 changed lines and 2 files', () => {
  assert.equal(SIZE_SKIP_MAX_LINES, 30);
  assert.equal(SIZE_SKIP_MAX_FILES, 2);
});

test('parseNumstat sums added and deleted lines, counts files and flags a binary row', () => {
  const p = parseNumstat('3\t1\tsrc/a.ts\n1\t0\tsrc/b.ts\n');
  assert.equal(p.lines, 5);
  assert.equal(p.files, 2);
  assert.equal(p.binary, false);
  assert.deepEqual(p.summary, []);
  assert.equal(parseNumstat('-\t-\tart/a.png\n').binary, true);
});

test('parseNumstat keeps every --summary line except delete mode', () => {
  const p = parseNumstat('2\t0\tsrc/a.ts\n0\t4\tsrc/old.ts\n delete mode 100644 src/old.ts\n create mode 100644 src/new.ts\n mode change 100644 => 100755 src/run.sh\n');
  assert.equal(p.summary.length, 2);
  assert.ok(p.summary.some((l) => /create mode/.test(l)));
  assert.ok(p.summary.some((l) => /mode change/.test(l)));
});

test('a 5-line done opens no review card and logs review-skipped-small {lines:5, files:1} (verdict half)', () => {
  assert.deepEqual(verdict(diff(5, 1)), { skip: true, lines: 5, files: 1 });
});

test('sizeSkipVerdict skips 30 lines 2 files and refuses 31 lines and 3 files', () => {
  assert.deepEqual(verdict(diff(30, 2)), { skip: true, lines: 30, files: 2 });
  const lines = verdict(diff(31, 1));
  assert.equal(lines.skip, false);
  assert.match(lines.reason, /lines/);
  const files = verdict(diff(6, 3));
  assert.equal(files.skip, false);
  assert.match(files.reason, /files/);
});

test('a 31-line done opens a review card (verdict half)', () => {
  assert.equal(verdict(diff(31, 1)).skip, false);
});

test('sizeSkipVerdict refuses an empty diff', () => {
  assert.equal(verdict(diff(0, 0)).skip, false);
});

test('sizeSkipVerdict refuses a create, a rename, a copy, a mode change and a binary row', () => {
  for (const line of [' create mode 100644 src/new.ts', ' rename src/{a.ts => b.ts} (100%)', ' copy src/{a.ts => c.ts} (90%)', ' mode change 100644 => 100755 src/run.sh']) {
    assert.equal(verdict(diff(2, 1, { summary: [line] })).skip, false, line);
  }
  assert.equal(verdict(diff(2, 1, { binary: true })).skip, false, 'binary');
  assert.equal(verdict(parseNumstat('2\t0\tsrc/a.ts\n create mode 100644 src/a.ts\n')).skip, false, 'parsed create');
  assert.equal(verdict(parseNumstat('2\t0\tsrc/a.ts\n0\t3\tsrc/b.ts\n delete mode 100644 src/b.ts\n')).skip, true, 'a delete alone does not refuse');
});

test('a small done after a send-back is judged a review, with or without noCodeChange; a small done never sent back still skips', () => {
  const sent = { head: 'a'.repeat(40), at: '2026-12-12T00:00:00Z', by: 'god' };
  const plain = verdict(diff(5, 1), { sentBackHead: sent });
  assert.equal(plain.skip, false);
  assert.equal(plain.reason, 'the card was sent back');
  const noChange = verdict(diff(5, 1), { sentBackHead: { ...sent, noCodeChange: true } });
  assert.equal(noChange.skip, false);
  assert.equal(noChange.reason, 'the card was sent back with no code change, so its done needs a review');
  assert.equal(verdict(diff(5, 1)).skip, true);
});

test('card checks refuse escalation, escalationHistory, sentBackHead, owed findings, review.by, Lime approval, net higher held, a closed card and another assignee', () => {
  const cases = {
    escalation: [{ escalation: { reason: 'too hard' } }],
    escalationHistory: [{ escalationHistory: [{ reason: 'too hard', at: '2026-12-12T00:00:00Z' }] }],
    sentBackHead: [{ sentBackHead: { head: 'a'.repeat(40), at: '2026-12-12T00:00:00Z', by: 'god' } }],
    sentBackNoCodeChange: [{ sentBackHead: { head: 'a'.repeat(40), at: '2026-12-12T00:00:00Z', by: 'god', noCodeChange: true } }],
    owed: [{}, { owed: 1 }],
    reviewBy: [{ review: { by: 'sprig', requestedAt: '2026-12-12T00:00:00Z' } }],
    limeApproval: [{}, { limeApproval: true }],
    netHigherHeld: [{ netHigherHeld: true }],
    closed: [{ status: 'done' }],
    reassigned: [{ assignee: 'w2' }]
  };
  for (const [name, [card, ctx]] of Object.entries(cases)) {
    const v = verdict(diff(5, 1), card, ctx || {});
    assert.equal(v.skip, false, name);
    assert.equal(typeof v.reason, 'string', name);
  }
});
