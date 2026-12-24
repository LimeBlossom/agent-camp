'use strict';

// Card 5582 (part a): see test-support/accepted-review-5582-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CARD, TOKENS, git, floor, seedReviews, addCommit, floorOpen, loopMails, reviewCount, closeReviews, HiveManager, REVIEW_LOOP_LIMIT } = require('../test-support/accepted-review-5582-fixture.cjs');

test('a done on an already-integrated branch closes a card holding another worker\'s accept', async (t) => {
  const f = await floor(t);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(f.card().reviewPassed, undefined);
});

test('the routed done closes the card and opens no review', async (t) => {
  const f = await floor(t);
  await f.route();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.deepEqual(f.opened, []);
});

test('an accept for content the merged head does not contain does not close the card', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { ...f.card().reviewPassed, head: 'a'.repeat(40) } }]);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an accept whose head is an ancestor of the merged head closes the card', async (t) => {
  const f = await floor(t);
  const parent = git(f.repo, 'rev-parse', `${f.tip}~1`);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { ...f.card().reviewPassed, head: parent } }]);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an accept for the same head on a different target does not close the card', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { ...f.card().reviewPassed, target: 'other/target' } }]);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('a fresh Hive read from the ledger closes the card and opens no review (existing alreadyMerged tests)', async (t) => {
  const f = await floor(t);
  // Camp restart: a new manager over the same home holds nothing but the ledger.
  const hive = new HiveManager(() => f.home);
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: f.repo } });
  const opened = [];
  hive.openReviewCard = (...args) => { opened.push(args[0]); return undefined; };
  const msg = hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${f.tip}.` }, 'bulbasaur');
  hive.autoFfMergeOnDone('bulbasaur', msg, hive.tasks().tasks, false);
  assert.equal(hive.tasks().tasks.find((x) => x.id === CARD).status, 'done');
  assert.deepEqual(opened, []);
});

test('an alreadyMerged result without a head does not close a card holding an accept', async (t) => {
  const f = await floor(t);
  const msg = f.hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch bulbasaur/${CARD} @ ${f.tip}.` }, 'bulbasaur');
  f.hive.presetFfResult = { result: { kind: 'skipped', ok: false, skipped: true, repo: f.repo, branch: `bulbasaur/${CARD}`, target: 'lime/local', reason: 'already on lime/local', cardId: CARD, alreadyMerged: true } };
  f.hive.autoFfMergeOnDone('bulbasaur', msg, undefined, false);
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an integrated branch with no accept still opens a review', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: undefined, branch: `bulbasaur/${CARD}` }]);
  await f.route();
  assert.deepEqual(f.opened, [CARD]);
});

// The backstop: the same card at the same head cannot open reviews without end (189 in one night).


test('review opens on one card at one head stop at the limit and mail the Boss once', async (t) => {
  const f = await floor(t);
  delete f.hive.openReviewCard;
  f.hive.writeTasks([{ ...f.card(), status: 'doing', branch: undefined, reviewPassed: undefined }]);
  const mails = [];
  const send = f.hive.send.bind(f.hive);
  f.hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
  assert.equal(typeof REVIEW_LOOP_LIMIT, 'number');
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 3; i++) {
    f.hive.openReviewCard(CARD, { head: f.tip });
    for (const rc of f.hive.readLedger().filter((c) => c.kind === 'review' && c.status !== 'done')) f.hive.patchTask(rc.id, { status: 'done' });
  }
  const opens = f.hive.readLedger().filter((c) => c.kind === 'review').length;
  assert.equal(opens, REVIEW_LOOP_LIMIT);
  assert.equal(mails.filter((m) => m.to !== undefined && /loop/i.test(m.subject)).length, 1, JSON.stringify(mails.map((m) => m.subject)));
});

test('the limit counts one head: a new head opens a review again', async (t) => {
  assert.equal(typeof REVIEW_LOOP_LIMIT, 'number');
  const f = await floor(t);
  delete f.hive.openReviewCard;
  f.hive.writeTasks([{ ...f.card(), status: 'doing', branch: undefined, reviewPassed: undefined }]);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 1; i++) {
    f.hive.openReviewCard(CARD, { head: f.tip });
    for (const rc of f.hive.readLedger().filter((c) => c.kind === 'review' && c.status !== 'done')) f.hive.patchTask(rc.id, { status: 'done' });
  }
  const before = f.hive.readLedger().filter((c) => c.kind === 'review').length;
  f.hive.openReviewCard(CARD, { head: 'f'.repeat(40) });
  assert.equal(f.hive.readLedger().filter((c) => c.kind === 'review').length, before + 1);
});

const KINDS = {
  declined: { ok: false, declined: true, reason: 'declined: needs review' },
  failed: { ok: false, failed: true, reason: 'merge failed: pre-flight' },
  conflict: { ok: false, conflict: true, reason: 'conflict in fix.txt' },
  escalated: { ok: false, escalated: true, reason: 'escalated to the Boss' },
  closed: { ok: false, closed: true, reason: 'branch closed' },
  'infra-unknown': { ok: false, infra: true, reason: 'unknown infra error: EIO' },
};
for (const [kind, extra] of Object.entries(KINDS)) {
  test('a ' + kind + ' merge result with a held accept does not close the card', async (t) => {
    const f = await floor(t);
    const msg = f.hive.normalize({ to: 'boss', act: 'done', subject: CARD + ' done', cardId: CARD, body: 'Branch bulbasaur/' + CARD + ' @ ' + f.tip + '.' }, 'bulbasaur');
    f.hive.presetFfResult = { result: { kind: 'declined', gate: 1, cause: 'merge', repo: f.repo, branch: 'bulbasaur/' + CARD, target: 'lime/local', cardId: CARD, head: f.tip, ...extra } };
    f.hive.autoFfMergeOnDone('bulbasaur', msg, undefined, false);
    assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  });
}

test('a fresh Hive over a ledger of limit review cards refuses and mails the Boss once', async (t) => {
  const f = await floor(t);
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date().toISOString());
  for (let round = 0; round < 2; round++) {
    const hive = new HiveManager(() => f.home);
    hive.stopRouter?.();
    const mails = [];
    const send = hive.send.bind(hive);
    hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
    hive.openReviewCard(CARD, { head: f.tip });
    hive.openReviewCard(CARD, { head: f.tip });
    assert.equal(hive.readLedger().filter((c) => c.kind === 'review').length, REVIEW_LOOP_LIMIT);
    assert.equal(mails.filter((m) => /loop/i.test(m.subject)).length, round === 0 ? 1 : 0, JSON.stringify(mails.map((m) => m.subject)));
  }
});

test('review cards older than the window are not counted', async (t) => {
  const f = await floor(t);
  delete f.hive.openReviewCard;
  seedReviews(f, REVIEW_LOOP_LIMIT, new Date(Date.now() - 2 * 3600 * 1000).toISOString());
  const before = f.hive.readLedger().filter((c) => c.kind === 'review').length;
  f.hive.openReviewCard(CARD, { head: f.tip });
  assert.equal(f.hive.readLedger().filter((c) => c.kind === 'review').length, before + 1);
});

// Round 2 of the design table (tables 3-5): tip guard, idempotence, limit edges, per-card dedupe.

test('an accept held while the card branch has newer commits does not close the card', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), branch: `bulbasaur/${CARD}`, reviewPassed: { ...f.card().reviewPassed, branch: `bulbasaur/${CARD}` } }]);
  addCommit(f.repo, `bulbasaur/${CARD}`, 'newer.txt');
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('a reassigned card whose original branch has newer commits outside the merged head does not close', async (t) => {
  const f = await floor(t);
  addCommit(f.repo, `tepig/${CARD}`, 'a-newer.txt');
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test("a reassigned card with both tips contained in the merged head closes (existing 'reassigned' test; newer commit not contained stays open (existing 255))", async (t) => {
  const f = await floor(t);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an alreadyMerged result on a card already done writes no second close (existing 267-274)', async (t) => {
  const f = await floor(t);
  f.done();
  assert.equal(f.card().status, 'done');
  const before = JSON.stringify(f.card());
  f.done();
  assert.equal(JSON.stringify(f.card()), before);
});

test('an alreadyMerged result on an escalated-tier card closes it once (existing 276-286)', async (t) => {
  const f = await floor(t);
  const esc = { reason: 'tier', by: 'boss', at: '2026-12-12T11:00:00.000Z' };
  f.hive.writeTasks([{ ...f.card(), escalation: esc }]);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.deepEqual(f.card().escalation, esc);
  const before = JSON.stringify(f.card());
  f.done();
  assert.equal(JSON.stringify(f.card()), before);
});
