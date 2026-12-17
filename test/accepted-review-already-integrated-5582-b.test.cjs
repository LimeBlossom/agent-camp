'use strict';

// Card 5582 (part b): see test-support/accepted-review-5582-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CARD, TOKENS, git, floor, seedReviews, addCommit, floorOpen, loopMails, reviewCount, closeReviews, HiveManager, REVIEW_LOOP_LIMIT } = require('../test-support/accepted-review-5582-fixture.cjs');

// The loop guard windows on Date.now(); freeze it so seeded ages are exact offsets from one instant, not a race with the wall clock.
const NOW = Date.parse('2026-12-16T12:00:00.000Z');
async function frozenFloor(t) {
  const f = await floor(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  return f;
}

test('a Boss mail that throws at the limit is not repeated and the refusal still holds', async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  let attempts = 0;
  f.hive.send = (m) => { if (/loop/i.test(String(m.subject))) { attempts++; throw new Error('mail down'); } mails.push(m); };
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 4; i++) {
    assert.doesNotThrow(() => f.hive.openReviewCard(CARD, { head: f.tip }));
    closeReviews(f);
  }
  assert.equal(reviewCount(f), REVIEW_LOOP_LIMIT);
  assert.equal(attempts, 1);
});

test('review opens on a card with no head stop at the limit', async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 3; i++) {
    f.hive.openReviewCard(CARD, {});
    closeReviews(f);
  }
  assert.equal(reviewCount(f), REVIEW_LOOP_LIMIT);
  assert.equal(loopMails(mails).length, 1, JSON.stringify(mails.map((m) => m.subject)));
});

test('a kept or reused review is not refused at the limit', async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date(NOW).toISOString());
  const rows = f.hive.tasks().tasks;
  const open = { id: 'rv-open', title: 'review', kind: 'review', status: 'todo', assignee: 'sprig', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: new Date(NOW).toISOString(), reviewOf: { card: CARD, head: f.tip } };
  f.hive.writeTasks([...rows, open]);
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(loopMails(mails).length, 0, JSON.stringify(mails.map((m) => m.subject)));
  assert.equal(f.hive.readLedger().find((c) => c.id === 'rv-open').status, 'todo');
});

test('a review card with an unparseable createdAt is not counted', async (t) => {
  const f = await frozenFloor(t);
  floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, 'not a date');
  const before = reviewCount(f);
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(reviewCount(f), before + 1);
});

// Age the first n seeded review cards of a card out of the window.
function ageOut(f, ids, createdAt) {
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (ids.includes(x.id) ? { ...x, createdAt } : x)));
}

test('a continuous loop across window expiry mails the Boss once', async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date(NOW - 600000).toISOString());
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(loopMails(mails).length, 1);
  ageOut(f, ['rv-old-0', 'rv-old-1'], new Date(NOW - 2 * 3600 * 1000).toISOString());
  for (let i = 0; i < 4; i++) { f.hive.openReviewCard(CARD, { head: f.tip }); closeReviews(f); }
  assert.equal(reviewCount(f), REVIEW_LOOP_LIMIT + 2);
  assert.equal(loopMails(mails).length, 1, JSON.stringify(mails.map((m) => m.subject)));
});

test('a second limit hit after a quiet window mails the Boss again', async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date(NOW - 600000).toISOString());
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(loopMails(mails).length, 1);
  const old = new Date(NOW - 2 * 3600 * 1000).toISOString();
  ageOut(f, Array.from({ length: REVIEW_LOOP_LIMIT }, (_, i) => 'rv-old-' + i), old);
  f.hive.openReviewCard(CARD, { head: f.tip });
  closeReviews(f);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 2; i++) { f.hive.openReviewCard(CARD, { head: f.tip }); closeReviews(f); }
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});

function seedTwo(f, headX, headY, createdAtY) {
  const mk = (card, i, createdAt, head) => ({ id: `rv-${card}-${i}`, title: 'review', kind: 'review', status: 'done', assignee: 'sprig', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt, reviewOf: { card, head } });
  const cardY = { ...f.card(), id: 'loopY5582', status: 'doing', branch: undefined, reviewPassed: undefined };
  const rows = [];
  for (let i = 0; i < REVIEW_LOOP_LIMIT; i++) rows.push(mk(CARD, i, new Date(NOW - 600000).toISOString(), headX));
  for (let i = 0; i < REVIEW_LOOP_LIMIT; i++) rows.push(mk('loopY5582', i, createdAtY, headY));
  f.hive.writeTasks([...f.hive.tasks().tasks.map((x) => (x.id === CARD ? { ...x, status: 'doing', branch: undefined, reviewPassed: undefined } : x)), cardY, ...rows]);
}

test('two cards at one head each mail the Boss once at the limit', async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  seedTwo(f, f.tip, f.tip, new Date(NOW - 600000).toISOString());
  f.hive.openReviewCard(CARD, { head: f.tip });
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  f.hive.openReviewCard(CARD, { head: f.tip });
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});

test("one card's in-window reviews do not keep another card's mark", async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  seedTwo(f, f.tip, f.tip, new Date(NOW - 600000).toISOString());
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  assert.equal(loopMails(mails).length, 1);
  // Y's reviews go quiet while X keeps reviews in the window at the same head.
  ageOut(f, Array.from({ length: REVIEW_LOOP_LIMIT }, (_, i) => 'rv-loopY5582-' + i), new Date(NOW - 2 * 3600 * 1000).toISOString());
  f.hive.openReviewCard('loopY5582', { head: f.tip });
  closeReviews(f);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 2; i++) { f.hive.openReviewCard('loopY5582', { head: f.tip }); closeReviews(f); }
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});

test('two cards with no head mail the Boss once each', async (t) => {
  const f = await frozenFloor(t);
  const mails = floorOpen(f);
  seedTwo(f, undefined, undefined, new Date(NOW - 600000).toISOString());
  f.hive.openReviewCard(CARD, {});
  f.hive.openReviewCard('loopY5582', {});
  assert.equal(loopMails(mails).length, 2, JSON.stringify(mails.map((m) => m.subject)));
});
