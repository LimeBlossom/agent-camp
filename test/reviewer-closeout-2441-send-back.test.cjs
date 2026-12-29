'use strict';

// Card 2441 reviewer close-out: send back, leftovers, exceptions, stale reports. Floor and design notes: test-support/reviewer-closeout-2441-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const HARM = require('../test-support/camp-harm.cjs');
const { computeWaitingOn, ID, REVIEWER, TOKENS, quiet, commit, CARD, floor } = require('../test-support/reviewer-closeout-2441-fixture.cjs');

// ---- step 3: send back -----------------------------------------------------

test('T9: a send back reaches the same worker on the same card with the fix list and the reviewer\'s escalate', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.sendBack({ escalate: { reason: 'the same guard was missed twice' } }));
  await f.settled(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  await quiet(f);
  const c = f.card();
  assert.ok(!c.assignee, 'back to the pool (card 3523)');
  assert.equal(c.preferredAssignee, 'w1', 'the author is the hint');
  assert.ok(['todo', 'doing'].includes(c.status));
  // The rework path (the one a Boss rework takes): card 2478 puts the fix list on the card, not in mail.
  assert.match(String(c.notes), /a guard that refuses the empty file/, 'the card carries the fix list');
  assert.equal(f.inbox('w1').filter((m) => m.rework === ID).length, 0, 'no rework mail');
  assert.match(JSON.stringify(c.sendBackHistory || []), /a guard that refuses the empty file/, 'the fix list is in the card\'s send-back history');
  assert.match(String(c.escalation && c.escalation.reason), /the same guard was missed twice/);
  assert.equal(c.review, undefined, 'the review wait is cleared');
  assert.ok(f.reviewCards().every((rc) => rc.status === 'done'));
  assert.equal(f.tip(), f.base);
  assert.deepEqual(f.bossMail(), []);
});

test('T9b: a send back on a card with no assignee ends the review wait and mails the Boss once with the fix list', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  await quiet(f);
  // The worker let go of the card while the review ran: nobody is there to take the fixes.
  f.hive.writeTasks(f.ledger().map((c) => (c && c.id === ID ? { ...c, assignee: undefined, handedOff: { ...c.handedOff, by: null } } : c)));
  f.report(f.sendBack());
  await f.settled(() => f.bossMail().length > 0, 'the no-assignee exception');
  await quiet(f);
  const c = f.card();
  assert.equal(c.review, undefined, 'review.by and review.stage are cleared');
  assert.match(String(c.bossTriage && c.bossTriage.reason), /no assignee/);
  assert.equal(f.bossMail().length, 1);
  assert.match(String(f.bossMail()[0].body), /a guard that refuses the empty file/, 'the Boss gets the fix list');
  assert.ok(f.reviewCards().every((rc) => rc.status === 'done'));
  assert.ok(!f.inbox('w1').some((m) => m.rework === ID), 'no rework mail goes out');
  assert.equal(f.tip(), f.base);
});

test('T10: the third send-back on one card mails the Boss once, and a replayed report does not mail again', async (t) => {
  const f = await floor(t, { card: { sendBacks: 2, reviewSendBacks: 2 } });
  f.done();
  await f.waitReview();
  const r = f.sendBack();
  f.report(r);
  await f.settled(() => f.bossMail().length > 0, 'the third-send-back mail');
  await quiet(f);
  f.report(r);
  await quiet(f);
  assert.equal(f.bossMail().length, 1);
  assert.ok(!f.card().assignee, 'the held card is not requeued to anyone (card 3523: the hand-off released it)');
});

test('T16: a done at a head the reviewer sent back opens no new review and tells the worker', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.sendBack());
  await f.settled(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  await quiet(f);
  const before = f.inbox('w1').length;
  f.done();
  await f.settled(() => f.inbox('w1').length > before, 'the refusal to the worker');
  await quiet(f);
  assert.equal(f.openReview(), undefined, 'no review at a head already sent back');
  // Card 3523: the send-back returned the card to the pool, so the refusal names that.
  assert.match(JSON.stringify(f.inbox('w1').slice(before)), /sent back|send-back/i);
  assert.deepEqual(f.bossMail(), []);
});

// ---- step 4: leftovers -----------------------------------------------------

test('T12: each reviewer leftover becomes its own pool card related to the source card, filed once', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const r = f.accept({ leftovers: [{ title: 'Tidy the feature loader', scenario: 'loading an empty feature file returns the wrong flag', ...HARM }, { title: 'Rename the feature flag', scenario: 'a flag named twice shadows the first', ...HARM }] });
  f.report(r);
  await f.settled(() => f.card().status === 'done', 'the close');
  await quiet(f);
  f.report(r);
  const left = () => f.ledger().filter((c) => c && ['Tidy the feature loader', 'Rename the feature flag'].includes(c.title));
  assert.equal(left().length, 2);
  for (const c of left()) {
    assert.equal(c.assignee || undefined, undefined, 'a pool card has no assignee');
    assert.equal(c.status, 'todo');
    assert.ok((c.related || []).includes(ID));
    assert.equal(c.priority, 'low', 'a leftover is low priority whatever the reviewed card was');
    assert.equal(c.leftoverOf, ID);
    assert.match(c.description, /Scenario: /);
  }
  assert.equal(f.card().description, CARD.description, 'leftovers are never folded into the source card');
});

test('T12b: a leftover card\'s own review files no leftover cards; the titles go onto its notes', async (t) => {
  const f = await floor(t, { card: { leftoverOf: 'task-parent' } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ leftovers: [{ title: 'Second-level defect', scenario: 'input X returns Y today' }] }));
  await f.settled(() => f.card().status === 'done', 'the close');
  await quiet(f);
  assert.equal(f.ledger().filter((c) => c && c.title === 'Second-level defect').length, 0);
  assert.match(String(f.card().notes), /Second-level defect/);
});

// ---- step 5: exceptions ----------------------------------------------------

test('T11: needs_boss holds the card, merges nothing and mails the Boss once with the reason', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ needs_boss: { reason: 'this overlaps card 2450 scope' } }));
  await f.settled(() => f.bossMail().length > 0, 'the needs_boss mail');
  await quiet(f);
  assert.equal(f.bossMail().length, 1);
  assert.match(JSON.stringify(f.bossMail()[0]), /overlaps card 2450 scope/);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(computeWaitingOn(f.card(), f.ledger()).some((w) => w.kind === 'boss-triage'));
});

test('T20: with the reviewer seat archived the done waits in a typed review wait and the Boss is mailed once', async (t) => {
  const f = await floor(t, { reviewer: 'archived' });
  f.done();
  await f.settled(() => f.bossMail().length > 0, 'the no-reviewer mail');
  await quiet(f);
  f.done();
  await quiet(f);
  assert.equal(f.bossMail().filter((m) => m.act !== 'done').length, 1);
  assert.ok(f.bossMail().every((m) => m.act !== 'done'), 'the done itself still does not go to the Boss');
  assert.ok(computeWaitingOn(f.card(), f.ledger()).some((w) => w.kind === 'review'));
  assert.equal(f.tip(), f.base);
});

test('a needs_boss hold whose reason reads like an approval stays the Boss\'s through the sweep', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ needs_boss: { reason: "the scope change needs Lime's approval" } }));
  await f.settled(() => f.bossMail().length > 0, 'the needs_boss mail');
  await quiet(f);
  const held = f.card().bossTriage;
  assert.equal(held.waitingOn, 'boss');
  assert.deepEqual(f.hive.sweepBossHolds(), []);
  assert.deepEqual(f.card().bossTriage, held);
});

// ---- stale and superseded reports ------------------------------------------

test('T13: an invalid report (send_back with no fixes) is refused to the reviewer and changes nothing', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.sendBack({ fixes: [] }));
  await f.settled(() => f.inbox(REVIEWER).some((m) => /fix/i.test(m.body || '')), 'the refusal');
  await quiet(f);
  assert.equal(f.card().sendBacks || 0, 0);
  assert.ok(f.openReview(), 'the review card stays open for a corrected report');
  assert.deepEqual(f.bossMail(), []);
});

test('T13b: an accept with an invalid Tokens value is refused to the reviewer, not the worker, and nothing merges', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const workerMail = f.inbox('w1').length;
  f.report(f.accept({ tokens: { ...TOKENS, net: 'cheaper' } }));
  await f.settled(() => f.inbox(REVIEWER).some((m) => /tokens\.net/.test(m.body || '')), 'the tokens refusal to the reviewer');
  await quiet(f);
  f.sends.push(Promise.resolve(f.hive.routeOnce()));
  await quiet(f);
  assert.equal(f.inbox('w1').length, workerMail, 'the worker is not asked to fix the reviewer\'s paperwork');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview(), 'the review card stays open for a corrected report');
  assert.deepEqual(f.bossMail(), []);
});

test('T13c: an accept whose reviewVerdicts name an unknown finding is refused to the reviewer; nothing merges or is written', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ reviewVerdicts: { 'nope00000#9': 'false' } }));
  await f.settled(() => f.inbox(REVIEWER).some((m) => /reviewVerdicts: unknown finding nope00000#9/.test(m.body || '')), 'the verdicts refusal');
  await quiet(f);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.card().reviewVerdicts, undefined);
  assert.equal(fs.existsSync(path.join(f.home, 'hive', 'merge-review-verdicts.json')), false);
  assert.ok(f.openReview(), 'the review card stays open for a corrected report');
  assert.deepEqual(f.bossMail(), []);
});

test('T13d: a typed review sent without its review card id is refused to the reviewer, never routed to the Boss', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  f.report(f.accept(), { cardId: undefined });
  await f.settled(() => f.inbox(REVIEWER).some((m) => (m.body || '').includes(rc.id)), 'the refusal naming the open review card');
  await quiet(f);
  f.sends.push(Promise.resolve(f.hive.routeOnce()));
  await quiet(f);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview(), 'the review card stays open');
  assert.deepEqual(f.bossMail(), [], 'the stray report never reaches the Boss');
});

test('T14: a report naming another head is dropped and the reviewer told; nothing merges', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ head: 'f'.repeat(40) }));
  await f.settled(() => f.inbox(REVIEWER).some((m) => (m.body || '').includes(f.head().slice(0, 7))), 'the stale-report notice');
  await quiet(f);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview());
  assert.deepEqual(f.bossMail(), []);
});

test('T14b: a report naming only a prefix of the reviewed head is refused; the full SHA is required', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ head: f.head().slice(0, 7) }));
  await f.settled(() => f.inbox(REVIEWER).some((m) => /full SHA/.test(m.body || '')), 'the full-SHA refusal');
  await quiet(f);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview());
  assert.deepEqual(f.bossMail(), []);
});

test('T15: a new worker done during a review moves the open review card to the new head', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const first = f.openReview().id;
  commit(f.wt, 'more.txt', 'more\n');
  f.done();
  await f.settled(() => f.openReview() && f.openReview().reviewOf.head === f.head(), 'the review card at the new head');
  await quiet(f);
  assert.equal(f.openReview().id, first, 'the same review card is kept');
  assert.equal(f.reviewCards().length, 1);
  assert.deepEqual(f.bossMail(), []);
});

test('T17: the Boss dropping the card mid-review closes the review card and a later accept merges nothing', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview().id;
  const out = path.join(f.home, 'hive', 'agents', 'god-1', 'outbox');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'drop.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: ID, status: 'done', merge: false, result: 'dropped' } }));
  f.sends.push(Promise.resolve(f.hive.routeOnce()));
  await quiet(f);
  await f.settled(() => f.card(rc).status === 'done', 'the superseded review card');
  await quiet(f);
  f.report(f.accept());
  await quiet(f);
  assert.equal(f.tip(), f.base);
});
