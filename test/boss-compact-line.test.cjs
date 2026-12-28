'use strict';

// After a compaction the Boss gets one line naming the cards held for it, and nothing when none is held.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { cardsHeldForBoss } = loadTs('src/shared/bossHold.ts');
const { bossCompactResumeText, isWorkStartPrompt, isInboxNudge, nudgeForWakeMode } = loadTs('src/shared/hiveNudge.ts');

const at = '2026-12-22T00:00:00Z';
const heldForBoss = (id) => ({ id, status: 'todo', title: 'Title ' + id, bossTriage: { at, reason: 'needs a ruling' } });
const heldForLime = (id) => ({ id, status: 'todo', title: 'Title ' + id, humanQA: [{ q: 'ok?' }], bossTriage: { at, reason: "the card needs Lime's approval", waitingOn: 'lime' } });

test('case 1: nothing waits on the Boss, so no line is built', () => {
  assert.deepEqual(cardsHeldForBoss([]), []);
  assert.deepEqual(cardsHeldForBoss([heldForLime('a')]), [], 'a card waiting on Lime does not count');
  assert.equal(bossCompactResumeText([]), '');
});

test('case 2: a card held for the Boss gets one short line naming its id, with no rules or files', () => {
  const ids = cardsHeldForBoss([heldForBoss('b1'), heldForLime('a')]);
  assert.deepEqual(ids, ['b1'], 'only the Boss-held card, not the Lime-held one');
  const line = bossCompactResumeText(ids);
  assert.match(line, /b1/);
  assert.equal(line.split('\n').length, 1, 'one line');
  assert.doesNotMatch(line, /boss-tasks\.md|memory\.md|inbox|every worker|Pichu/, 'no rules and no files to read');
  assert.equal(isWorkStartPrompt(line), true);
  assert.equal(isInboxNudge(line), false);
});

test('case 3: the line never names mail, so pending mail reaches the Boss only through the inbox nudge', () => {
  const line = bossCompactResumeText(cardsHeldForBoss([heldForBoss('b1')]));
  assert.doesNotMatch(line, /mail|message/i);
});

test('case 4: at closing time the line is dropped; in normal time it is delivered', () => {
  const line = bossCompactResumeText(['b1']);
  assert.equal(nudgeForWakeMode(line, 'normal', [], 'boss'), line);
  assert.equal(nudgeForWakeMode(line, 'closing', [], 'boss'), null);
});
