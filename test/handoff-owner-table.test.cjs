'use strict';

// camp-merge-approvals-through-boss: one rule decides when an approval hold goes to the Boss. While a worker, a live
// review or an open question has the card, the hand-off only stores its facts (reason, measured growth, source); the
// event that ends the other owner's turn runs it again from them. Rows are who has the card, columns what happens.

const test = require('node:test');
const assert = require('node:assert/strict');
const { ID, BRANCH, TARGET, REVIEWER, TOKENS, floor, commit, quiet } = require('../test-support/reviewer-closeout-2441-fixture.cjs');

const REASON = 'the done needs Lime (measured prompt growth)';
const MEASURED = 900;
const HIGHER = { ...TOKENS, net: 'higher', adds: 'one extra wake per ask' };
const QUESTION = 'Which colour?';
const DONE = { from: 'w1', subject: ID + ' done', body: 'Branch: ' + BRANCH };
const AT = '2026-12-24T10:00:00.000Z';

const holds = (f) => f.hive.inbox('god-1').filter((m) => m.bossKind === 'approval-hold' && m.cardId === ID);
const source = (f) => ({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: f.doneHead });
const patch = (f, p) => assert.ok(f.hive.patchTask(ID, p), 'patch applied');

/** The hold a measured done makes, called the two ways the merge gate calls it. */
function hold(f) {
  f.doneHead ??= f.head();
  const card = f.card();
  if (f.hive.validReviewWait(card)) f.hive.handApprovalToBoss(ID, { reason: REASON, source: source(f), owed: true, measured: MEASURED });
  else f.hive.routeReviewWait(ID, { cause: 'net-higher-hold', source: source(f), measured: MEASURED, reason: REASON });
}

function openReview(f) {
  assert.ok(f.hive.openReviewCard(ID, { ...source(f), done: DONE }), 'a review card opened');
}

/** Handed to the Boss, the Boss's question answered, and the same worker has the card again. */
function takenBack(f, status) {
  hold(f);
  patch(f, { humanQA: [{ q: '**Which option?**', askedAt: AT, askedBy: 'god-1', a: 'B', answeredAt: AT }] });
  patch(f, { status, assignee: 'w1', assignment: 'manual', releasedBy: undefined, bossTriage: undefined });
}

const STATES = {
  none: (f) => { patch(f, { status: 'todo', assignee: undefined }); },
  'worker doing': (f) => takenBack(f, 'doing'),
  'worker todo': (f) => takenBack(f, 'todo'),
  'worker parked': (f) => {
    takenBack(f, 'doing');
    f.hive.applyTaskMessage('w1', 'task-patch', { id: ID, waitingOn: { kind: 'restart', why: 'a new build' } });
    assert.ok(f.card().workerWait, 'parked');
  },
  'live review': (f) => { f.doneHead = f.head(); openReview(f); hold(f); },
  'live review of a mailed hold': (f) => { hold(f); openReview(f); },
  'open question': (f) => {
    patch(f, { humanQA: [{ q: QUESTION, askedAt: AT, askedBy: 'god-1' }] });
    hold(f);
    // The branch moves on, so only the stored source still names what the done was measured at.
    commit(f.wt, 'later.txt', 'later\n');
  },
  'handed to the Boss': (f) => hold(f)
};

const TRIGGERS = {
  done: hold,
  'token-cost change': (f) => patch(f, { tokens: HIGHER }),
  answer: async (f) => {
    patch(f, { humanQA: (f.card().humanQA ?? []).map((e) => (e.a ? e : { ...e, a: 'blue', answeredAt: new Date().toISOString() })) });
    await f.hive.routeOnce();
  },
  'review verdict': async (f) => {
    if (f.openReview()) f.report(f.accept());
    await quiet(f);
  },
  'start sweep': async (f) => {
    f.hive = await f.open();
    f.hive.sweepBossHolds();
    f.hive.releaseWorkerWaits({ now: new Date().toISOString(), appStart: true });
    f.hive.sweepBossHolds();
    await f.hive.routeOnce();
  }
};

// The owner after the trigger, then the Boss mails sent before it and by it.
const BOSS = 'boss', WORKER = 'worker', REVIEW = 'review', LIME = 'question', NOBODY = 'nobody';
const TABLE = {
  none: { before: 0, done: [BOSS, 1], 'token-cost change': [NOBODY, 0], answer: [NOBODY, 0], 'review verdict': [NOBODY, 0], 'start sweep': [NOBODY, 0] },
  'worker doing': { before: 1, done: [BOSS, 1], 'token-cost change': [WORKER, 0], answer: [WORKER, 0], 'review verdict': [WORKER, 0], 'start sweep': [WORKER, 0] },
  'worker todo': { before: 1, done: [BOSS, 1], 'token-cost change': [WORKER, 0], answer: [WORKER, 0], 'review verdict': [WORKER, 0], 'start sweep': [WORKER, 0] },
  'worker parked': { before: 1, done: [BOSS, 1], 'token-cost change': [NOBODY, 0], answer: [NOBODY, 0], 'review verdict': [NOBODY, 0], 'start sweep': [NOBODY, 0] },
  'live review': { before: 0, done: [REVIEW, 0], 'token-cost change': [REVIEW, 0], answer: [REVIEW, 0], 'review verdict': [BOSS, 1], 'start sweep': [REVIEW, 0] },
  'live review of a mailed hold': { before: 1, done: [REVIEW, 0], 'token-cost change': [REVIEW, 0], answer: [REVIEW, 0], 'review verdict': [BOSS, 0], 'start sweep': [REVIEW, 0] },
  'open question': { before: 0, done: [LIME, 0], 'token-cost change': [LIME, 0], answer: [BOSS, 1], 'review verdict': [LIME, 0], 'start sweep': [LIME, 0] },
  'handed to the Boss': { before: 1, done: [BOSS, 0], 'token-cost change': [BOSS, 1], answer: [BOSS, 0], 'review verdict': [BOSS, 0], 'start sweep': [BOSS, 0] }
};

function assertOwner(f, owner, was) {
  const card = f.card();
  if (owner === REVIEW) {
    assert.deepEqual(card.review, was.review, 'the review record is untouched');
    assert.equal(card.review.by, REVIEWER);
    assert.ok(f.openReview(), 'its review card is still open');
    return;
  }
  if (owner === LIME) {
    assert.equal(card.review?.by, 'lime', 'the card waits on the answer');
    assert.equal(card.humanQA.filter((e) => !e.a && !e.dismissedAt).length, 1, 'the question is still open');
    assert.equal(card.bossTriage, undefined);
    return;
  }
  assert.equal(card.review, undefined, 'no review record is left');
  assert.equal(f.openReview(), undefined, 'no review card is left open');
  assert.equal(card.bossTriage?.waitingOn, owner === BOSS ? 'boss' : undefined);
  if (owner === WORKER) {
    assert.equal(card.assignee, 'w1');
    assert.equal(card.status, was.status);
  }
}

for (const [state, row] of Object.entries(TABLE)) {
  for (const [trigger, run] of Object.entries(TRIGGERS)) {
    const [owner, sent] = row[trigger];
    test(`${state}, then ${trigger}: ${owner} has the card and the Boss gets ${sent} mail`, async (t) => {
      const f = await floor(t, { card: { approvalRequired: true } });
      f.hive.stopRouter?.();
      await STATES[state](f);
      assert.equal(holds(f).length, row.before, 'mails before the trigger');
      const was = f.card();
      const seen = new Set(holds(f).map((m) => m.id));
      await run(f);
      const fresh = holds(f).filter((m) => !seen.has(m.id));
      assert.equal(fresh.length, sent, 'mails the trigger sent');
      assertOwner(f, owner, was);
      for (const m of fresh) {
        const text = m.subject + '\n' + m.body;
        assert.ok(text.includes(REASON), 'the mail gives the done\'s reason: ' + text);
        assert.ok(text.includes('+' + MEASURED + ' characters'), 'the mail gives the measured growth');
        for (const part of [BRANCH, f.wt, f.doneHead]) assert.ok(text.includes(part), 'the mail names the done\'s ' + part);
      }
      assert.equal((f.card().humanQA ?? []).filter((e) => e.askedBy === 'harness').length, 0, 'Camp writes no ask');
    });
  }
}

test('a cost that moves during the review of a mailed hold is mailed once, after the verdict', async (t) => {
  const f = await floor(t, { card: { approvalRequired: true } });
  hold(f);
  openReview(f);
  patch(f, { tokens: HIGHER });
  assert.equal(holds(f).length, 1, 'nothing is mailed mid-review');
  f.report(f.accept({ tokens: HIGHER }));
  await quiet(f);
  assert.equal(holds(f).length, 2);
  assert.match(holds(f).map((m) => m.body).join(), /one extra wake per ask/);
  assert.equal(f.openReview(), undefined);
});

test('a send-back during a deferred hand-off drops it, so nothing is mailed until the next done', async (t) => {
  const f = await floor(t, { card: { approvalRequired: true } });
  f.doneHead = f.head();
  openReview(f);
  hold(f);
  f.report(f.sendBack());
  await quiet(f);
  f.hive.sweepBossHolds();
  assert.equal(holds(f).length, 0);
  assert.equal(f.card().bossTriage, undefined);
  assert.equal(f.card().approvalHandoff?.source, undefined);
});

test('a review that ends with no verdict leaves its hold owned: one mail, or a review still open', async (t) => {
  const f = await floor(t, { card: { approvalRequired: true } });
  f.doneHead = f.head();
  openReview(f);
  hold(f);
  f.hive.setArchived(REVIEWER, true, { caller: 'card-close', reason: 'test' });
  assert.ok(f.hive.patchTask(f.openReview().id, { status: 'done', merge: false, result: 'dropped' }));
  await quiet(f);
  // With no live reviewer the card waits for one, and the Boss is told.
  assert.equal(f.card().review?.stage, 'no-reviewer', JSON.stringify(f.card().review));
  assert.equal(holds(f).length, 0);
  assert.equal(f.hive.inbox('god-1').filter((m) => m.bossKind === 'review-unavailable').length, 1);});

test('an accept while a question is open waits for the answer, then mails the accepted head', async (t) => {
  const f = await floor(t, { card: { approvalRequired: true } });
  f.doneHead = f.head();
  openReview(f);
  patch(f, { humanQA: [{ q: QUESTION, askedAt: AT, askedBy: 'god-1' }] });
  f.report(f.accept());
  await quiet(f);
  assert.equal(holds(f).length, 0);
  assert.equal(f.card().review?.by, 'lime');
  await TRIGGERS.answer(f);
  assert.equal(holds(f).length, 1);
  assert.ok(holds(f)[0].body.includes(f.doneHead));
  assert.equal(f.card().bossTriage?.waitingOn, 'boss');
});
