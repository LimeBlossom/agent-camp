'use strict';

// Camp's own review send-backs move a card up one model from the third one on, so a card cannot loop on one model.
// Card 2409: only review send-backs count (card.reviewSendBacks); the Boss's other send-backs do not.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { reviewEscalation, REVIEW_ESCALATE_AT } = loadTs('src/main/hive.ts');

test('the harness escalates from the third send-back; the Boss and workers decide their own', () => {
  assert.equal(REVIEW_ESCALATE_AT, 3);
  assert.equal(reviewEscalation('harness', 2), undefined);
  assert.match(reviewEscalation('harness', 3).reason, /send-back 3/);
  assert.ok(reviewEscalation('harness', 7));
  assert.equal(reviewEscalation('god', 5), undefined);
});

test('the rework plan uses the computed escalation for its target, note and card fields', () => {
  const src = hiveSource();
  assert.match(src, /const escalate = design \? undefined : msg\.escalate \|\| reviewEscalation\(sender, reviewSendBacks\);/);
  assert.match(src, /const target = escalate \? this\.escalationTargetFor\(assignee\) : undefined;/);
  assert.match(src, /if \(escalate\) \{\n\s+const reason = escalate\.reason\.trim\(\);/);
  assert.match(src, /\$\{this\.reviewEscalatedNote\(initial\.cardId\)\}/);
});
