'use strict';
// Card task-20261223044757-719: after a compaction the Boss's compact line names held cards only.
// Pending inbox mail is carried by the Boss's inbox nudge alone, so the compaction must leave the
// shared nudge ledger untouched. The renderer's own nudge timer is not run here; only the helpers it relies on are.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { NudgeLedger } = loadTs('src/main/nudgeLedger.ts');
const { cardsHeldForBoss } = loadTs('src/shared/bossHold.ts');
const { bossCompactResumeText } = loadTs('src/shared/hiveNudge.ts');

const at = '2026-12-22T00:00:00Z';
const heldForBoss = (id) => ({ id, status: 'todo', title: 'Title ' + id, bossTriage: { at, reason: 'needs a ruling' } });
const mail = ['m-1', 'm-2'];

test('pending mail with nothing held: the compaction sends no line and leaves the mail claimable once', () => {
  const ledger = new NudgeLedger();
  ledger.startSession('god', []);
  const line = bossCompactResumeText(cardsHeldForBoss([]));
  assert.equal(line, '', 'no line when no card is held, whatever mail is pending');
  assert.deepEqual(ledger.claim('god', mail, false), mail, 'the first nudge names the pending mail');
  assert.deepEqual(ledger.claim('god', mail, false), [], 'a second trigger names nothing new');
});

test('pending mail plus a hold: the line names the card id only, and the mail is still claimable once', () => {
  const ledger = new NudgeLedger();
  ledger.startSession('god', []);
  const line = bossCompactResumeText(cardsHeldForBoss([heldForBoss('b1')]));
  assert.equal(line, 'CONTEXT COMPACTED: waiting on you: b1.');
  assert.doesNotMatch(line, /m-1|m-2/, 'the line never names mail ids');
  assert.deepEqual(ledger.claim('god', mail, false), mail, 'the inbox nudge still names the mail');
  assert.deepEqual(ledger.claim('god', mail, false), []);
});
