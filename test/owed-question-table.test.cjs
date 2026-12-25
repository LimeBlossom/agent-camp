'use strict';

// Card 795 as a table: where the ask is, what state it is in and who closes the card. A card that owes Lime a
// question closes only once Lime can see the ask on a card that is still open, or has already dealt with it, and
// then only by the Boss's close or a harness close that finds the ask already there: Camp never closes it for an ask.

const test = require('node:test');
const assert = require('node:assert/strict');
const { ID, quiet, floor } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { phoneSnapshot } = loadTs('src/main/phone.ts');
const { withAnswer } = loadTs('src/shared/answerAsk.ts');
const { openBossHolds } = loadTs('src/shared/bossHold.ts');
globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
let waitsOnHuman, parseTasks;
try { ({ waitsOnHuman, parseTasks } = loadTs('src/renderer/src/components/TasksKanban.tsx')); } finally { delete globalThis.window; }

const OWED = { question: 'Which roof colour?', options: ['red', 'blue'] };
const RESEARCH = { noBranch: true, card: { kind: 'research', steps: [{ title: 'write up', kind: 'research' }] } };
const CARDS = {
  related: { id: 'task-ask', title: 'ask card', status: 'todo', assignee: 'w1', related: [ID] },
  waiting: { id: 'task-parent', title: 'parent card', status: 'blocked', assignee: 'w1', dependsOn: [ID] },
  done: { id: 'task-old', title: 'closed card', status: 'done', assignee: 'w1', related: [ID] }
};
const UNMARKED = { owedAsk: undefined };
const STATES = {
  open: {},
  answered: { a: 'red' },
  dismissed: { dismissedAt: new Date().toISOString() },
  // Only an ask Camp marked at the Boss's write counts. These carry no mark, whoever wrote them.
  'merge, open': { ...UNMARKED, askedBy: 'harness' },
  'merge, answered': { ...UNMARKED, askedBy: 'harness', a: 'good' },
  'merge, change request': { ...UNMARKED, askedBy: 'harness', a: 'make the door wider first' },
  'merge, dismissed': { ...UNMARKED, askedBy: 'harness', dismissedAt: new Date().toISOString() },
  'token, answered': { ...UNMARKED, tokensAsk: true, a: 'yes' },
  'Boss key ask, answered': { ...UNMARKED, askedBy: 'god-1', secret: 'apikey:openai', a: 'saved' },
  'Boss on_approve, answered': { ...UNMARKED, askedBy: 'god-1', a: 'good' },
  'no author, answered': { ...UNMARKED, a: 'yes' }
};
// The Boss's own ask, as the task-patch path stores it.
const ask = (over = {}) => ({ q: 'Roof: red or blue?', askedAt: new Date().toISOString(), askedBy: 'god-1', owedAsk: true, ...over });
const askId = (place) => (place === 'held' ? ID : CARDS[place].id);
const place = (f, where, entry) => {
  if (where === 'held') f.hive.patchTask(ID, { humanQA: [entry] });
  else if (f.card(CARDS[where].id)) f.hive.patchTask(CARDS[where].id, { humanQA: [entry] });
  else f.hive.writeTasks([...f.ledger(), { ...CARDS[where], humanQA: [entry] }]);
};

const bossClose = (f) => f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, status: 'done' });
async function reviewed(t, opts, ready, report = {}) {
  const f = await floor(t, opts);
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  ready(f);
  f.report(f.accept(report));
  return f;
}
// Each closer sets the floor up, lets `ready` place the ask, then tries the close.
const CLOSERS = {
  // The card carries the stored merge:false of a research card; the Boss sends none, so this is no drop.
  'Boss patch': async (t, ready) => {
    const f = await floor(t, { ...RESEARCH, card: { ...RESEARCH.card, merge: false, owedQuestion: { ...OWED, at: new Date().toISOString() } } });
    ready(f);
    f.closeOut = bossClose(f);
    return f;
  },
  'reviewer accept, nothing to merge': (t, ready) => reviewed(t, RESEARCH, ready),
  'harness merge': (t, ready) => reviewed(t, {}, ready),
  'needs_boss, then the Boss closes': async (t, ready) => {
    const f = await reviewed(t, RESEARCH, ready, { needs_boss: { reason: 'your call' } });
    await quiet(f);
    f.closeOut = bossClose(f);
    return f;
  }
};

const mails = (f) => f.bossMail().filter((m) => !m.subject.startsWith('task-patch refused'));
const owedMails = (f) => mails(f).filter((m) => m.bossKind === 'owed-question');
function lists(f) {
  const tasks = f.ledger();
  const deps = { token: () => 's', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks }), transcript: () => null, answer: () => ({ ok: true }), message: () => ({ ok: true }) };
  return { phone: phoneSnapshot(deps, 'test').asks.map((a) => a.id), desktop: tasks.filter(waitsOnHuman).map((c) => c.id) };
}
function assertRow(f, { closed, listed, owed }) {
  assert.equal(f.card().status === 'done', closed, closed ? 'the card closes' : 'the card stays open');
  assert.deepEqual(lists(f), { phone: listed, desktop: listed });
  assert.equal(owedMails(f).length, owed, 'owed-question mails');
}

// where / state => does the card close, which card's ask does Lime see, is the Boss told to ask.
const ROWS = [
  ['nowhere', 'none', false, null, 1],
  ['held', 'open', false, 'held', 0],
  ['held', 'answered', true, null, 0],
  ['held', 'dismissed', true, null, 0],
  ['related', 'open', true, 'related', 0],
  ['related', 'answered', true, null, 0],
  ['related', 'dismissed', true, null, 0],
  ['waiting', 'open', true, 'waiting', 0],
  ['waiting', 'answered', true, null, 0],
  ['waiting', 'dismissed', true, null, 0],
  ['done', 'open', false, null, 1],
  ['done', 'answered', true, null, 0],
  ['done', 'dismissed', true, null, 0]
];

// An unmarked ask, wherever it sits: the card stays open and the Boss is told to ask.
const GATE_ROWS = [
  ['held', 'merge, answered', false, null, 1],
  ['held', 'merge, change request', false, null, 1],
  ['held', 'Boss on_approve, answered', false, null, 1],
  ['held', 'no author, answered', false, null, 1],
  ['held', 'Boss key ask, answered', false, null, 1],
  ['related', 'Boss key ask, answered', false, null, 1],
  ['related', 'Boss on_approve, answered', false, null, 1],
  ['held', 'merge, dismissed', false, null, 1],
  ['held', 'token, answered', false, null, 1],
  ['related', 'merge, open', false, 'related', 1],
  ['related', 'merge, answered', false, null, 1]
];

// The ask already exists when the close is tried.
for (const [closer, run] of Object.entries(CLOSERS)) {
  // The Boss's own close is refused whole and answered with the question: no hold, and no mail besides the refusal.
  const bossCloses = closer === 'Boss patch' || closer.startsWith('needs_boss');
  for (const [where, state, closed, seen, owed] of [...ROWS, ...GATE_ROWS]) {
    test(`${closer}: ask ${where}, ${state}`, async (t) => {
      const f = await run(t, (floorNow) => { if (where !== 'nowhere') place(floorNow, where, ask(STATES[state])); });
      await quiet(f);
      assertRow(f, { closed, listed: seen ? [askId(seen)] : [], owed: bossCloses ? 0 : owed });
      if (bossCloses) {
        // An open ask on a card in the Boss's review is refused as a pending approval before the owed question is read.
        const pendingAsk = closer.startsWith('needs_boss') && where === 'held' && state === 'open';
        if (closer === 'Boss patch' || !closed) assert.equal(f.closeOut.ok, closed, 'the Boss close: ' + f.closeOut.reason);
        if (!closed && !pendingAsk) assert.ok(f.closeOut.reason.includes(OWED.question) && f.closeOut.reason.includes('owedQuestionSettled'), 'the refusal names the question and the settle: ' + f.closeOut.reason);
        assert.equal(f.card().askHold, undefined, 'a refused close leaves no hold');
      }
      // An open ask on the card holds a merge as any ask does (one notice). After needs_boss the Boss hears the
      // decision, and closing a card with no branch adds the merge path's notice, with or without a question.
      const mergeHeld = closer === 'harness merge' && where === 'held' && state === 'open';
      const others = closer.startsWith('needs_boss') ? (closed ? 2 : 1) : mergeHeld ? 1 : 0;
      assert.equal(mails(f).length, (bossCloses ? 0 : owed) + others, 'no other Boss mail: ' + mails(f).map((m) => m.subject).join(' / '));
      if (closer === 'harness merge') assert.equal(f.tip() === f.base, mergeHeld, 'the branch merges');
    });
  }
}

// The card is held first; the ask arrives afterwards and Lime then deals with it the way the phone does:
// the answer saved and routed in one go.
const holdReason = (f) => openBossHolds(f.ledger()).find((h) => h.id === ID)?.reason ?? '';
async function held(t, closer = 'reviewer accept, nothing to merge') {
  const f = await CLOSERS[closer](t, () => {});
  await quiet(f);
  return f;
}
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
