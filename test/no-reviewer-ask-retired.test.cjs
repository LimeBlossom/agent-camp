'use strict';

// A missing reviewer is Camp's to wait out: Lime is never asked about it, and the sweep retires the asks older builds
// left open. Seeded with the two cards whose asks reached Lime on 12-15.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { costMarker } = loadTs('src/main/askCost.ts');
const { answerPlayerTextHold } = loadTs('src/main/playerTextGate.ts');

const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const ASKED_AT = '2026-12-15T13:21:00.000Z';
const REAL_IDS = ['task-20261212190449-louwgm', 'task-20261211203034-loudnf'];
const DONE = { from: 'w1', subject: 'done', body: 'Fix is ready.' };
const legacyQ = (id) => `${id} review wait: no reviewer available (a review wait with no reviewer was rerouted)\n\nAnswer yes to send it to a reviewer; no to send it back to .`;
const newQ = `**Card: send it to a reviewer?**\n\nWhy it needs you: no reviewer available (merge refused).\n\nYes sends it to a reviewer (an accept merges through the gate). No: send it back to the Boss.\n\n${costMarker(TOKENS)}`;
const ask = (q) => ({ q, answers: ['Yes', 'No'], askedAt: ASKED_AT });
const limeWait = { by: 'lime', requestedAt: ASKED_AT, asks: 1, done: DONE };

async function floor(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'no-reviewer-ask-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'rvA', name: 'RevA', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  const base = { project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', brief: 'b' };
  hive.writeTasks(cards.map((c) => ({ ...base, title: c.id, status: 'doing', ...c })));
  return {
    hive,
    card: (id) => hive.tasks().tasks.find((x) => x.id === id),
    reviewerOff: (off) => { hive.agentOff = (id) => off && id === 'rvA'; }
  };
}
const openAsks = (c) => (c.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
const askedCard = (id, q = legacyQ(id), extra = {}) => ({ id, status: 'blocked', humanQA: [ask(q)], review: limeWait, ...extra });

test('with no live reviewer a refused merge waits for one: no ask, held done kept', async (t) => {
  const f = await floor(t, [{ id: 'c1', assignee: 'w1', review: { by: 'boss', requestedAt: ASKED_AT, done: DONE } }]);
  f.reviewerOff(true);
  assert.equal(f.hive.routeReviewWait('c1', { cause: 'auto-merge-refused', reason: 'merge refused' }), 'awaiting-reviewer');
  const c = f.card('c1');
  assert.equal(openAsks(c).length, 0);
  assert.equal(c.review.stage, 'no-reviewer');
  assert.deepEqual(c.review.done, DONE);
  assert.equal(f.hive.rerouteBareReviews().count, 0, 'the wait holds while no reviewer is live');

  f.reviewerOff(false);
  f.hive.rerouteBareReviews();
  assert.equal(f.hive.openReviewCardsOf('c1').length, 1, 'the returning reviewer gets it');
  assert.equal(f.card('c1').review.by, 'rvA');
  assert.deepEqual(f.card('c1').review.done, DONE);
});

test('a returning reviewer gets a waiting approve-action card, not a Lime ask', async (t) => {
  const f = await floor(t, [{ id: 'c1', status: 'todo', approveAction: { type: 'merge', q: 'old' }, review: { by: 'reviewer', stage: 'no-reviewer', requestedAt: ASKED_AT } }]);
  f.hive.rerouteBareReviews();
  assert.equal(f.card('c1').review.by, 'rvA');
  assert.equal(openAsks(f.card('c1')).length, 0);
});

test('a review that may not open goes to the worker, or to the pool when no worker holds the card', async (t) => {
  const review = { by: 'boss', requestedAt: ASKED_AT };
  const f = await floor(t, [
    { id: 'mine', assignee: 'w1', netAllow: 'example.com', review },
    { id: 'pooled', review }
  ]);
  f.hive.openReviewCard = () => undefined;
  assert.equal(f.hive.routeReviewWait('mine', { cause: 'auto-merge-refused', reason: 'merge refused' }), 'worker');
  assert.equal(f.hive.routeReviewWait('pooled', { cause: 'auto-merge-refused', reason: 'merge refused' }), 'pool');
  for (const id of ['mine', 'pooled']) {
    assert.equal(openAsks(f.card(id)).length, 0, id);
    assert.equal(f.card(id).review, undefined, id);
    assert.equal(f.card(id).status, 'todo', id);
  }
  assert.equal(f.card('mine').assignee, 'w1');
});

test('the Boss gets one mail, not two, when a held merge finds no reviewer', async (t) => {
  const f = await floor(t, [{ id: 'c1', assignee: 'w1' }]);
  f.reviewerOff(true);
  f.hive.holdForBoss('w1', 'god', { branch: 'w1/c1', cardId: 'c1' }, 'not merged', 'merge refused');
  await f.hive.flushWrites();
  const mail = f.hive.inbox('god').filter((m) => /c1/.test(m.subject));
  assert.equal(mail.length, 1, JSON.stringify(mail.map((m) => m.subject)));
  assert.doesNotMatch(mail[0].body, /reviewer has it/);
  assert.match(mail[0].body, /No reviewer is live.*Restore the reviewer/);
  assert.equal(f.card('c1').review.stage, 'no-reviewer');
});

test('a refused merge that also needs a yes is not offered for a hand merge', async (t) => {
  const f = await floor(t, [{ id: 'c1', assignee: 'w1', approvalRequired: true }]);
  f.reviewerOff(true);
  f.hive.holdForBoss('w1', 'god', { branch: 'w1/c1', cardId: 'c1' }, 'not merged', 'merge refused');
  await f.hive.flushWrites();
  const mail = f.hive.inbox('god').filter((m) => /c1/.test(m.subject));
  assert.equal(mail.length, 1, JSON.stringify(mail.map((m) => m.subject)));
  assert.match(mail[0].body, /No reviewer is live/);
  assert.doesNotMatch(mail[0].body, /or merge it by hand/);
  assert.match(mail[0].body, /do not merge it by hand before Lime's yes/);
});

const HELD = { repo: '/nowhere/repo', branch: 'w1/c1', target: 'main', worktree: '/nowhere/wt' };
const HEAD = 'abcdef1234567890abcdef1234567890abcdef12';
const branchOf = (f) => {
  const rc = f.hive.openReviewCardsOf('c1')[0];
  return rc && { repo: rc.reviewOf.repo, branch: rc.reviewOf.branch, head: rc.reviewOf.head, target: rc.reviewOf.target, worktree: rc.reviewOf.worktree };
};
const hold = (f) => f.hive.holdForBoss('w1', 'god', { ...HELD, head: HEAD, cardId: 'c1' }, 'not merged', 'merge refused');

test('a held merge that waited for a reviewer is reviewed on its own branch', async (t) => {
  const f = await floor(t, [{ id: 'c1', assignee: 'w1' }]);
  f.reviewerOff(true);
  hold(f);
  assert.equal(f.card('c1').review.stage, 'no-reviewer');
  f.reviewerOff(false);
  f.hive.rerouteBareReviews();
  assert.deepEqual(branchOf(f), { ...HELD, head: HEAD });
});

test('a review card closed with no verdict reopens on the held branch, not an older passed one', async (t) => {
  const f = await floor(t, [{ id: 'c1', assignee: 'w1', reviewPassed: { repo: '/nowhere/repo', branch: 'w1/old', target: 'main' } }]);
  hold(f);
  const first = f.hive.openReviewCardsOf('c1')[0].id;
  f.hive.patchTask(first, { status: 'done', merge: false });
  f.hive.revalidateReviewWait('c1', 'review-card-closed');
  assert.notEqual(f.hive.openReviewCardsOf('c1')[0]?.id, first);
  assert.deepEqual(branchOf(f), { ...HELD, head: HEAD });
});

test('a review whose reviewer left and returned keeps the held branch', async (t) => {
  const f = await floor(t, [{ id: 'c1', assignee: 'w1' }]);
  hold(f);
  assert.deepEqual(branchOf(f), { ...HELD, head: HEAD });
  f.reviewerOff(true);
  f.hive.openReviewCard('c1', { head: HEAD });
  f.reviewerOff(false);
  f.hive.openReviewCard('c1', { head: HEAD });
  assert.deepEqual(branchOf(f), { ...HELD, head: HEAD });
});

for (const a of ['good', 'make the tail longer']) {
  test(`the Boss gets only the answer mail when "${a}" lands on a card in review with no reviewer`, async (t) => {
    const q = '**Is the tail right?**';
    const f = await floor(t, [{ id: 'c1', assignee: 'w1', status: 'blocked', review: { requestedAt: ASKED_AT }, humanQA: [{ q, askedAt: ASKED_AT, a, answeredAt: ASKED_AT }] }]);
    f.reviewerOff(true);
    assert.deepEqual(f.hive.routeHumanAnswer('c1', q, a), { assignee: null, boss: true });
    await f.hive.flushWrites();
    const subjects = f.hive.inbox('god').filter((m) => /c1/.test(m.subject)).map((m) => m.subject);
    assert.deepEqual(subjects, ['HUMAN ANSWER on task "c1"']);
    assert.equal(f.card('c1').review.stage, 'no-reviewer');
    assert.equal(openAsks(f.card('c1')).length, 0);
  });
}

for (const off of [false, true]) {
  test(`the sweep retires the open asks and reroutes both cards, reviewer ${off ? 'off' : 'live'}`, async (t) => {
    const f = await floor(t, REAL_IDS.map((id) => askedCard(id)));
    f.reviewerOff(off);
    assert.deepEqual(f.hive.rerouteBareReviews().routed.map((r) => r.id).sort(), [...REAL_IDS].sort());
    for (const id of REAL_IDS) {
      const c = f.card(id);
      assert.equal(openAsks(c).length, 0, id);
      assert.equal(c.humanQA.length, 1, 'no new ask');
      assert.ok(c.humanQA[0].dismissedAt && c.humanQA[0].supersededBy);
      assert.equal(c.status, 'todo', 'no longer blocked on Lime');
      assert.ok(f.hive.validReviewWait(c));
      assert.deepEqual(c.review.done, DONE, 'the held done is kept');
      if (off) assert.equal(c.review.stage, 'no-reviewer');
      else assert.equal(c.review.by, 'rvA');
    }
    await f.hive.flushWrites();
    assert.equal(f.hive.inbox('god').filter((m) => /ASK DISMISSED/.test(m.subject)).length, 0, 'Lime dismissed nothing');
    const before = JSON.stringify(REAL_IDS.map(f.card));
    assert.equal(f.hive.rerouteBareReviews().count, 0);
    assert.equal(JSON.stringify(REAL_IDS.map(f.card)), before, 'a second sweep changes nothing');
  });
}

test('an ask in the current wording is retired, with or without a review left on the card', async (t) => {
  const f = await floor(t, [askedCard('a', newQ), askedCard('b', newQ, { review: undefined })]);
  f.hive.rerouteBareReviews();
  for (const id of ['a', 'b']) {
    assert.equal(openAsks(f.card(id)).length, 0, id);
    assert.equal(f.card(id).review.by, 'rvA', id);
  }
});

test('asks that do need Lime stay open', async (t) => {
  const bossQ = 'No reviewer available for the art pass: skip it?';
  const costQ = newQ.replace('no reviewer available (merge refused)', 'the card needs your approval');
  const f = await floor(t, [
    askedCard('boss', bossQ),
    askedCard('cost', costQ),
    askedCard('both', undefined, { humanQA: [ask(legacyQ('both')), ask(bossQ)] })
  ]);
  f.hive.rerouteBareReviews();
  assert.deepEqual(openAsks(f.card('boss')).map((e) => e.q), [bossQ]);
  assert.deepEqual(openAsks(f.card('cost')).map((e) => e.q), [costQ]);
  assert.deepEqual(openAsks(f.card('both')).map((e) => e.q), [bossQ], 'only the stale ask is retired');
  assert.equal(f.card('both').review.by, 'lime');
  assert.equal(f.card('both').status, 'blocked');
});

test('a cut with no worker on record still goes back for rework', () => {
  const reworks = [];
  const hive = { patchTask: () => true, appendLog: () => {}, applyRework: (_from, msg) => { reworks.push(msg); return { ok: true }; } };
  answerPlayerTextHold.call(hive, { id: 'c1', playerTextHold: { strings: ['x'] } }, 'cut');
  assert.deepEqual(reworks.map((m) => [m.rework, m.to]), [['c1', '']]);
});
