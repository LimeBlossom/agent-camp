'use strict';

// The owed-question table (test-support/owed-question-table-fixture.cjs), the other order: the card is held first and
// the ask arrives afterwards.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ID, quiet, OWED, CARDS, ROWS, ask, askId, place, bossClose, owedMails, assertRow, holdReason, held, parseTasks, withAnswer } = require('../test-support/owed-question-table-fixture.cjs');

for (const [where, state, closed, seen] of ROWS.filter(([w]) => w !== 'nowhere')) {
  test(`held, then ask ${where}, ${state}`, async (t) => {
    const f = await held(t);
    // The Boss's own ask on the held card goes the way patch_card sends it.
    if (where === 'held') f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, humanQAAppend: { q: ask().q, answers: OWED.options } });
    else place(f, where, ask());
    await quiet(f);
    const entry = f.card(askId(where)).humanQA.at(-1);
    const workerMail = f.inbox('w1').length;
    if (state === 'answered') {
      place(f, where, { ...entry, a: 'red', answeredAt: new Date().toISOString() });
      f.hive.routeHumanAnswer(askId(where), entry.q, 'red');
    } else if (state === 'dismissed') place(f, where, { ...entry, dismissedAt: new Date().toISOString() });
    await quiet(f);
    assert.notEqual(f.card().status, 'done', 'Camp does not close the card itself');
    assert.equal(f.card().askHold, true);
    assert.equal(/ready/.test(holdReason(f)), closed, 'the hold list: ' + holdReason(f));
    assert.equal(bossClose(f).ok, closed, 'the Boss close');
    await quiet(f);
    assertRow(f, { closed, listed: seen ? [askId(seen)] : [], owed: 1 });
    if (where === 'held') assert.equal(f.inbox('w1').length, workerMail, 'the finished worker is not mailed');
  });
}

// routeHumanAnswer sends each shape of ask somewhere else; none may move a finished card or wake its worker.
// A review hands the card off (no assignee); a merged card is held the same way.
for (const closer of ['reviewer accept, nothing to merge', 'harness merge']) for (const [shape, extra, answer] of [['free text', {}, 'red'], ['yes/no', { answers: 'yes_no' }, 'yes'], ['yes/no turned down', { answers: 'yes_no' }, 'make it green']]) {
  test(`${closer}: held, then a ${shape} ask answered the way the phone does it`, async (t) => {
    const f = await held(t, closer);
    const entry = ask(extra);
    place(f, 'held', entry);
    await quiet(f);
    const workerMail = f.inbox('w1').length;
    place(f, 'held', { ...entry, a: answer, answeredAt: new Date().toISOString() });
    f.hive.routeHumanAnswer(ID, entry.q, answer);
    await quiet(f);
    assert.deepEqual([f.card().status === 'done', f.card().askHold], [false, true], 'the card is still held, not closed or reopened');
    assert.equal(f.inbox('w1').length, workerMail, 'the finished worker is not mailed');
    assert.equal(f.inbox('god-1').filter((m) => m.bossKind === 'human-answer').length, 1, 'the Boss reads the answer');
    assert.equal(bossClose(f).ok, true);
    await quiet(f);
    const card = f.card();
    assert.deepEqual([card.status, card.review, card.bossTriage, card.askHold], ['done', undefined, undefined, undefined]);
    assert.equal(f.inbox('w1').length, workerMail, 'the close does not mail the finished worker');
  });
}

test('an ask retired by a newer one is not Lime dismissing it', async (t) => {
  const f = await held(t);
  const first = ask({ askedAt: new Date().toISOString() });
  const retired = { ...first, dismissedAt: new Date().toISOString(), supersededBy: new Date().toISOString() };
  f.hive.patchTask(ID, { humanQA: [retired] });
  await quiet(f);
  assert.notEqual(f.card().status, 'done');
});

test('an open ask on a shelved card does not release the card: Lime cannot see it', async (t) => {
  const f = await held(t);
  f.hive.writeTasks([...f.ledger(), { ...CARDS.related, status: 'blocked', backloggedAt: new Date().toISOString(), humanQA: [ask()] }]);
  await quiet(f);
  assert.notEqual(f.card().status, 'done');
});

test('one mail for each question, not each card', async (t) => {
  const f = await held(t);
  // A harness close has nobody to tell, so it is the one that mails; the Boss's refused close is its own answer.
  const harnessClose = () => f.hive.patchTask(ID, { status: 'done' });
  bossClose(f);
  harnessClose();
  await quiet(f);
  assert.equal(owedMails(f).length, 1);
  f.hive.patchTask(ID, { owedQuestion: { question: 'Which door colour?', options: ['oak', 'pine'], at: new Date().toISOString() } });
  harnessClose();
  harnessClose();
  bossClose(f);
  await quiet(f);
  assert.equal(owedMails(f).length, 2);
  assert.ok(owedMails(f).some((m) => m.body.includes('Which door colour?')));
});

test('the mail says to ask Lime and then close the card', async (t) => {
  const f = await held(t);
  assert.match(owedMails(f)[0].body, /Ask Lime, then close the card/);
  assert.match(owedMails(f)[0].body, /Camp does not close it/);
});

const bossPatch = (f, id, body) => f.hive.applyTaskMessage('god-1', 'task-patch', { id, ...body });
const bossAsk = { humanQAAppend: { q: 'Roof: red or blue?', answers: OWED.options } };

test('a Boss ask moved to another card by supersededBy keeps its mark and lets the Boss close the card', async (t) => {
  const f = await held(t);
  const from = { id: 'task-from', title: 'old ask card', status: 'todo', assignee: 'w1', dependsOn: [] };
  f.hive.writeTasks([...f.ledger(), from, { ...CARDS.related, dependsOn: [] }]);
  bossPatch(f, from.id, bossAsk);
  await quiet(f);
  assert.notEqual(f.card().status, 'done', 'the ask is on an unrelated card');
  bossPatch(f, from.id, { supersededBy: CARDS.related.id });
  await quiet(f);
  const moved = f.card(CARDS.related.id).humanQA.at(-1);
  assert.deepEqual([moved.q, moved.owedAsk], [bossAsk.humanQAAppend.q, true]);
  assert.notEqual(f.card().status, 'done', 'Camp does not close the card itself');
  assert.equal(bossClose(f).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
});

test('a newer Boss ask retires the first and both keep the mark', async (t) => {
  const f = await held(t);
  bossPatch(f, ID, bossAsk);
  bossPatch(f, ID, { humanQAAppend: { ...bossAsk.humanQAAppend, q: 'Roof, again: red or blue?' } });
  await quiet(f);
  const [first, second] = f.card().humanQA;
  assert.ok(first.supersededBy);
  assert.deepEqual([first.owedAsk, second.owedAsk], [true, true]);
  assert.notEqual(f.card().status, 'done');
});

test('a send-back keeps the mark on the Boss ask', async (t) => {
  const f = await held(t);
  bossPatch(f, ID, bossAsk);
  bossPatch(f, ID, { status: 'todo' });
  await quiet(f);
  assert.equal(f.card().humanQA[0].owedAsk, true);
});

// The kanban card re-parses the ledger and saves its own copy of the asks.
test('answered on the desktop kanban card, the ask keeps its mark and the Boss can close the card', async (t) => {
  const f = await held(t);
  bossPatch(f, ID, bossAsk);
  await quiet(f);
  const shown = parseTasks({ tasks: f.ledger() }).find((c) => c.id === ID).humanQA;
  f.hive.patchTask(ID, { humanQA: withAnswer(shown, shown.at(-1), 'red', new Date().toISOString()) }, { actor: 'lime' });
  f.hive.routeHumanAnswer(ID, bossAsk.humanQAAppend.q, 'red');
  await quiet(f);
  const [entry] = f.card().humanQA;
  assert.deepEqual([entry.a, entry.askedBy, entry.owedAsk], ['red', 'god-1', true]);
  assert.notEqual(f.card().status, 'done', 'Camp does not close the card itself');
  assert.equal(bossClose(f).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
});
