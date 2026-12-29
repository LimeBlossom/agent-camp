'use strict';

// Card 795 as a table: where the ask is, what state it is in and who closes the card. A card that owes Lime a
// question closes only once Lime can see the ask on a card that is still open, or has already dealt with it, and
// then only by the Boss's close or a harness close that finds the ask already there: Camp never closes it for an ask.
// The cases are split across the owed-question-table*.test.cjs files so no one file nears the gate's per-file
// --test-timeout under load.

const test = require('node:test');
const assert = require('node:assert/strict');
const { ID, quiet, floor } = require('./reviewer-closeout-2441-fixture.cjs');
const loadTs = require('./load-ts.cjs');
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

/** The cases where the ask already exists when the close is tried: the closers `wanted` picks by name, over the rows
 *  `wantedRow` picks. */
function existingAskCases(wanted, wantedRow = () => true) {
  for (const [closer, run] of Object.entries(CLOSERS).filter(([name]) => wanted(name))) {
    // The Boss's own close is refused whole and answered with the question: no hold, and no mail besides the refusal.
    const bossCloses = closer === 'Boss patch' || closer.startsWith('needs_boss');
    for (const [where, state, closed, seen, owed] of [...ROWS, ...GATE_ROWS].filter(wantedRow)) {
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
        const others = closer.startsWith('needs_boss') ? (closed ? 2 : 1) : 0;
        assert.equal(mails(f).length, (bossCloses ? 0 : owed) + others, 'no other Boss mail: ' + mails(f).map((m) => m.subject).join(' / '));
        if (mergeHeld) {
          // The approval hold waits behind the question (card camp-merge-approvals-through-boss) and is mailed once it is answered.
          f.hive.patchTask(ID, { humanQA: f.card().humanQA.map((e) => ({ ...e, a: 'red', answeredAt: new Date().toISOString() })) });
          f.hive.revalidateReviewWait(ID, 'lime-answered');
          await quiet(f);
          assert.deepEqual(mails(f).map((m) => m.bossKind), ['approval-hold'], 'one approval mail after the answer');
        }
        if (closer === 'harness merge') assert.equal(f.tip() === f.base, mergeHeld, 'the branch merges');
      });
    }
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

module.exports = { ID, quiet, OWED, CARDS, ROWS, GATE_ROWS, ask, askId, place, bossClose, mails, owedMails, assertRow, holdReason, held, existingAskCases, parseTasks, withAnswer };
