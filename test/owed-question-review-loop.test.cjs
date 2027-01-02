'use strict';

// Card camp-owed-question-review-loop: once a review accepts a head, Camp never opens another review of that same
// head by itself. A card that owes Lime a question stays held for the Boss quietly, across restarts, and closes on
// the Boss's close without a new review.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { floor, quiet, ID, BRANCH, TARGET, git } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const { logText } = require('../test-support/hive-log.cjs');
const { RULINGS_PROJECT, RULING_CLOSES_DIR, writeRulingClose, applyRulingCloses } = loadTs('src/main/rulingClose.ts');
const { OUTSIDE_DONE_DIR, writeOutsideDone, applyOutsideDone } = loadTs('src/main/outsideDone.ts');

const OWED = { question: 'Which roof colour?', options: ['red', 'blue'] };
const ASK = { humanQAAppend: { q: 'Roof: red or blue?', answers: OWED.options } };
const boss = (f, body, id = ID) => f.hive.applyTaskMessage('god-1', 'task-patch', { id, ...body });
const close = (f) => boss(f, { status: 'done' });
const owedMails = (f) => f.bossMail().filter((m) => m.bossKind === 'owed-question');
const unmerged = (f) => git('-C', f.repo, 'log', '--format=%s', TARGET + '..' + BRANCH);
const logRows = (hive) => {
  hive.flushWritesSync();
  return logText(hive).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

function limeAnswers(f, a, id = ID) {
  const qa = f.card(id).humanQA;
  const e = qa.at(-1);
  f.hive.patchTask(id, { humanQA: [...qa.slice(0, -1), { ...e, a, answeredAt: new Date().toISOString() }] }, { actor: 'lime' });
  f.hive.routeHumanAnswer(id, e.q, a);
}

async function restart(f) {
  f.hive.flushWritesSync();
  f.hive = await f.open();
  await f.hive.resumeReviewWaits();
  await quiet(f);
}

test('owed question with branch already on target: one review, one Boss mail, no second review-open (also after restart), Boss closes without review', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  // Branch lands on the target before the reviewer's accept replays the done.
  git('-C', f.repo, 'merge', '--ff-only', BRANCH);
  assert.equal(unmerged(f), '', 'branch is already on target');
  f.report(f.accept());
  await quiet(f);

  assert.equal(f.reviewCards().length, 1, 'no second review opened');
  assert.equal(f.openReview(), undefined, 'no open review card left');
  assert.notEqual(f.card().status, 'done', 'card stays open for Boss');
  assert.equal(f.card().askHold, true, 'card is held for owed question');
  assert.equal(f.card().reviewPassed?.head, head, 'accepted reviewPassed is kept');
  assert.equal(f.card().review?.by, undefined, 'review wait is cleared');
  assert.equal(owedMails(f).length, 1, 'one Boss owed-question mail');
  const rows = logRows(f.hive);
  assert.equal(rows.filter((r) => r.kind === 'review-open' && r.id === ID).length, 1);
  assert.equal(rows.filter((r) => r.kind === 'review-held-done-closed' && r.id === ID).length, 0, 'held close is not logged as closed');
  assert.equal(rows.filter((r) => r.kind === 'review-held-done-held' && r.id === ID).length, 1, 'held close is logged as held');

  // Camp restart must not replay or open another review.
  await restart(f);
  assert.equal(f.reviewCards().length, 1, 'still one review after restart');
  assert.equal(f.openReview(), undefined, 'no open review after restart');
  assert.equal(f.card().askHold, true);
  assert.equal(f.card().reviewPassed?.head, head);
  assert.equal(owedMails(f).length, 1, 'still one Boss mail after restart');

  // Boss closes after settling: no new review.
  assert.equal(boss(f, { status: 'done', owedQuestionSettled: { reason: 'ruled red' } }).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
  assert.equal(f.card().askHold, undefined);
  assert.equal(f.reviewCards().length, 1, 'Boss close needs no new review');
});

test('owed question with branch still to merge: merges, one review, one Boss mail, no second review-open (also after restart), Boss closes without review', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  f.report(f.accept());
  await quiet(f);

  assert.equal(unmerged(f), '', 'branch merged onto target');
  assert.notEqual(f.tip(), f.base);
  assert.equal(f.reviewCards().length, 1, 'only one review');
  assert.equal(f.openReview(), undefined);
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.card().askHold, true);
  assert.equal(f.card().reviewPassed?.head, head, 'accepted reviewPassed is kept');
  assert.equal(f.card().review?.by, undefined);
  assert.equal(owedMails(f).length, 1, 'one Boss owed-question mail');
  const rows = logRows(f.hive);
  assert.equal(rows.filter((r) => r.kind === 'review-held-done-closed' && r.id === ID).length, 0);
  assert.equal(rows.filter((r) => r.kind === 'review-held-done-held' && r.id === ID).length, 1);

  await restart(f);
  assert.equal(f.reviewCards().length, 1, 'still one review after restart');
  assert.equal(f.openReview(), undefined);
  assert.equal(owedMails(f).length, 1);

  assert.equal(boss(f, ASK).ok, true);
  await quiet(f);
  limeAnswers(f, 'blue');
  await quiet(f);
  assert.equal(close(f).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
  assert.equal(f.reviewCards().length, 1, 'Boss close needs no new review');
});

test('card that owes nothing closes as today (both already on target and still to merge)', async (t) => {
  for (const preMerge of [false, true]) {
    const f = await floor(t);
    f.done();
    await f.waitReview();
    if (preMerge) git('-C', f.repo, 'merge', '--ff-only', BRANCH);
    f.report(f.accept());
    await quiet(f);
    assert.equal(f.card().status, 'done', 'preMerge=' + preMerge);
    assert.equal(f.card().askHold, undefined);
    assert.equal(f.reviewCards().length, 1);
    assert.equal(owedMails(f).length, 0);
    const rows = logRows(f.hive);
    assert.equal(rows.filter((r) => r.kind === 'review-held-done-closed' && r.id === ID).length, 1, 'preMerge=' + preMerge);
  }
});

test('openReviewCard refuses an already-accepted head and logs it, unless Boss or send-back asked', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  f.report(f.accept());
  await quiet(f);
  assert.equal(f.reviewCards().length, 1);

  // Unprompted openReviewCard at the accepted head is refused and logged.
  const refused = f.hive.openReviewCard(ID, { head });
  assert.equal(refused, undefined);
  assert.equal(f.reviewCards().length, 1);
  assert.ok(logRows(f.hive).some((r) => r.kind === 'review-open-refused-already-accepted' && r.id === ID && r.head === head));

  // Boss-requested review at the same head is allowed.
  const bossReview = f.hive.openReviewCard(ID, { head, requestedBy: 'boss' });
  assert.ok(bossReview, 'Boss-requested review opens');
  assert.equal(f.reviewCards().length, 2);
});

test('a send-back at the same head (noCodeChange) still gets its review after an accept', async (t) => {
  const f = await floor(t, { card: { assignment: 'manual' } });
  const head = f.head();
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  f.report(f.accept());
  await quiet(f);
  assert.equal(f.reviewCards().length, 1);
  assert.equal(f.card().reviewHistory.at(-1).verdict, 'accept');
  assert.equal(f.card().reviewPassed?.head, head);

  // Boss sends the card back at the same head with noCodeChange: true.
  const rw = f.hive.reworkFromPatch('god-1', 'task-patch', { id: ID, rework: { fixes: 'confirm roof art note', escalate: false, noCodeChange: true } });
  assert.equal(rw.ok, true);
  await quiet(f);
  assert.equal(f.card().sentBackHead?.noCodeChange, true);

  // Worker reclaims the reworked card and sends a fresh done at the same head -> must open a 2nd review.
  f.hive.patchTask(ID, { assignee: 'w1', status: 'doing' });
  f.done({ owedQuestion: OWED });
  await quiet(f);
  assert.equal(f.reviewCards().length, 2, 'noCodeChange send-back opens a new review at the same head');
  assert.equal(f.openReview()?.reviewOf?.head, head);
});

test('closeReplayedReviewDone returns held, closed or refused (never a boolean)', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  git('-C', f.repo, 'merge', '--ff-only', BRANCH);
  f.report(f.accept());
  await quiet(f);
  // Already held for Boss; calling closeReplayedReviewDone again directly reports 'held', not true or false.
  const held = f.hive.closeReplayedReviewDone(ID, head, TARGET, true);
  assert.equal(held, 'held');
  // Refused when card is not closable (already done).
  assert.equal(boss(f, { status: 'done', owedQuestionSettled: { reason: 'done' } }).ok, true);
  await quiet(f);
  assert.equal(f.hive.closeReplayedReviewDone(ID, head, TARGET, true), 'refused');
});

test('applyRulingCloses and applyOutsideDone consume the file and log held (not closed) when closeTask holds the card', (t) => {
  const hiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owed-relay-close-'));
  t.after(() => fs.rmSync(hiveRoot, { recursive: true, force: true }));
  const cards = [
    { id: 'ruling-1', title: 'R', project: RULINGS_PROJECT, status: 'todo', owedQuestion: OWED },
    { id: 'out-1', title: 'O', project: 'PokeCamp', status: 'todo', owedQuestion: OWED },
  ];
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: cards }));

  const rw = writeRulingClose(hiveRoot, { cardId: 'ruling-1', answer: 'red' }, 'outside');
  assert.equal(rw.ok, true);
  const rLogs = [];
  assert.equal(applyRulingCloses(hiveRoot, {
    tasks: () => ({ tasks: cards }),
    patchTask: () => { throw new Error('expected closeTask'); },
    closeTask: () => 'held',
    log: (e) => rLogs.push(e),
    reject: () => { throw new Error('unexpected reject'); },
  }), 0);
  assert.deepEqual(fs.readdirSync(path.join(hiveRoot, RULING_CLOSES_DIR)).filter((f) => f.endsWith('.json')), []);
  assert.equal(fs.readdirSync(path.join(hiveRoot, RULING_CLOSES_DIR, '.done')).length, 1);
  assert.equal(rLogs.length, 1);
  assert.equal(rLogs[0].kind, 'ruling-close-held');

  const ow = writeOutsideDone(hiveRoot, { cardId: 'out-1', result: 'done', limeApproval: 'yes' }, 'outside');
  assert.equal(ow.ok, true);
  const oLogs = [];
  assert.equal(applyOutsideDone(hiveRoot, {
    tasks: () => ({ tasks: cards }),
    patchTask: () => { throw new Error('expected closeTask'); },
    closeTask: () => 'held',
    log: (e) => oLogs.push(e),
    isBoss: () => false,
    review: () => { throw new Error('unexpected review'); },
    reject: () => { throw new Error('unexpected reject'); },
  }), 0);
  assert.deepEqual(fs.readdirSync(path.join(hiveRoot, OUTSIDE_DONE_DIR)).filter((f) => f.endsWith('.json')), []);
  assert.equal(fs.readdirSync(path.join(hiveRoot, OUTSIDE_DONE_DIR, '.done')).length, 1);
  assert.equal(oLogs.length, 1);
  assert.equal(oLogs[0].kind, 'outside-done-held');
});
