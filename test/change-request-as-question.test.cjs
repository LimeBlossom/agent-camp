'use strict';

// Lime answered an ask with "Can we make it thinner or translucent?" and Camp read it as a question back: the ask stayed
// open and the Boss had to reword the answer to close it. A real question must still keep the ask open (card 656).

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { makeRepos, floor, git, Q, test } = require('../test-support/approved-merge-fixture.cjs');

const { classifyApproveAnswer, classifyAskAnswer, isQuestionAnswer } = loadTs('src/shared/askAnswerClass.ts');
const { answerAsk } = loadTs('src/shared/answerAsk.ts');
const { BOSS_CHAT_VIA, writeAskAnswer, applyAskAnswers } = loadTs('src/main/askRelay.ts');

const CHANGE = 'Can we make it thinner or translucent?';
const LABELLED = 'C: Can we make it thinner or translucent?';
const REAL_QUESTION = 'is it using the fluid sim?';
const HEDGED = 'good, but can we make it dimmer?';
const ASKED_AT = '2026-11-12T00:00:00Z';

/** The desktop intake: answerAsk over the floor's ledger and router. */
async function desk(f, text) {
  const card = f.get();
  const open = card.humanQA.find((e) => e.q === Q && !e.a && !e.dismissedAt);
  assert.ok(open, 'an open ask to answer');
  await answerAsk({
    patchTask: async (id, patch) => ({ ok: f.hive.patchTask(id, patch) }),
    humanAnswer: async (id, q, a) => f.hive.routeHumanAnswer(id, q, a),
  }, card, open, text);
  await f.idle();
}

/** The Boss's answer_ask: a queued boss-chat answer applied on the floor's hive. */
async function bossRecords(f, answer) {
  const hiveRoot = path.join(f.home, 'hive');
  await f.hive.flushWrites();
  const w = writeAskAnswer(hiveRoot, { cardId: 'c', answer }, 'god-1', new Date(), BOSS_CHAT_VIA);
  assert.equal(w.ok, true, w.error);
  const applied = applyAskAnswers(hiveRoot, {
    tasks: () => f.hive.tasks(),
    patchTask: (id, patch) => f.hive.patchTask(id, patch),
    routeAnswer: (id, q, a) => { f.hive.routeHumanAnswer(id, q, a); },
    reject: (_r, reason) => { throw new Error(`rejected: ${reason}`); },
  });
  assert.equal(applied, 1);
  await f.idle();
}

/** The Boss's mail, waking or digest: an answer the harness already acted on (re-queued, held) is filed straight to .done. */
function bossText(f) {
  const done = path.join(f.home, 'hive', 'agents', 'god-1', 'inbox', '.done');
  const filed = fs.existsSync(done) ? fs.readdirSync(done).map((n) => JSON.parse(fs.readFileSync(path.join(done, n), 'utf8'))) : [];
  return f.bossMail().concat(filed).map((m) => m.body);
}

function assertClosedUnmerged(f, repos, answer) {
  assert.equal(f.get().humanQA[0].a, answer, 'the exact words are the recorded answer');
  assert.equal(f.head(), repos.base, 'nothing merged');
  assert.equal(f.get().limeApproval, undefined, 'no approval recorded');
  assert.ok(bossText(f).some((l) => l.includes(answer)), 'the Boss is mailed the answer');
  assert.ok(!bossText(f).some((l) => /asked a question/.test(l)), 'and not told it was a question');
}

const PARTIAL_PRAISE = 'The main effect is a little too bright, can we make it thinner or translucent?';

test('a request for a change is a change however it is phrased', () => {
  for (const a of [CHANGE, 'can we make it thinner', 'Could it be thinner?', 'could it be a bit more translucent?', 'Could it be blue instead?', 'Can you remove the glow?',
    "Can't we make it darker?", 'can the smoke be made darker?', 'can we have it smaller?', 'can we make it 1.5x bigger?', 'The smoke looks heavy. Can we make it thinner?',
    PARTIAL_PRAISE, "it's still too bright, can we make it dimmer?"]) {
    assert.equal(classifyApproveAnswer(a), 'change', a);
  }
});

test('a real question stays a question, even one that opens like a request', () => {
  for (const a of [REAL_QUESTION, 'could it be a bug?', 'Could it be user error?', 'can we merge it?', "can't we merge?", 'can you explain it?', 'can we change it later?',
    'can we make it thinner? is it using the fluid sim?', 'why can we make it thinner?', 'should it be longer',
    'can we make it thinner, is it using the fluid sim?', 'can we make it thinner. is it using the fluid sim', 'can we move on?', 'can we make the deadline?',
    'can you remove the glow, or should I keep it?',
    'why is it so bright, can we make it dimmer?', 'can we make it thinner, is that hard?', 'can we make it by Friday?', 'can we make it?',
    "isn't it bright, can we make it dimmer?", 'wondering if that is the sim, can we make it thinner?']) {
    assert.equal(classifyApproveAnswer(a), 'question', a);
  }
});

test('a reply that opens with an option label is an answer, whatever punctuation follows, and never an approval', () => {
  for (const entry of [{ answers: ['A', 'B', 'C'] }, { answers: ['A', 'B', 'C'], approves: ['A'] }, { answers: ['A', 'B', 'C'], approves: ['C'] }]) {
    for (const p of [':', '.', ',', ';', ')', ' -', '!', '/', '\n', '\u2026']) {
      for (const words of ['can we make it thinner or translucent?', 'is it using the fluid sim?']) {
        const a = `C${p} ${words}`;
        assert.equal(isQuestionAnswer(entry, a), false, JSON.stringify(a));
        assert.notEqual(classifyAskAnswer(entry, a), 'approve', JSON.stringify(a));
      }
    }
    for (const a of ['A\nis it using the fluid sim?', 'A\ndoes the smoke move?', 'A\nany word on the smoke?', 'C \r\nwhy is it so dark?']) {
      assert.equal(isQuestionAnswer(entry, a), false, JSON.stringify(a));
      assert.notEqual(classifyAskAnswer(entry, a), 'approve', JSON.stringify(a));
    }
    for (const a of ['C is the smoke one?', 'B or C?', 'A darker one?', 'B-roll?', REAL_QUESTION]) assert.equal(isQuestionAnswer(entry, a), true, a);
  }
});

test('a change request phrased as a question closes the merge ask, unmerged, and mails the Boss', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  await desk(f, CHANGE);
  assertClosedUnmerged(f, repos, CHANGE);
  assert.equal(f.get().approveAction, undefined, 'the merge action is spent');
});

test('a labelled change request closes an option ask, unmerged, and mails the Boss', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { humanQA: [{ q: Q, askedAt: ASKED_AT, answers: ['A', 'B', 'C'], approves: ['A'] }] } });
  await desk(f, LABELLED);
  assertClosedUnmerged(f, repos, LABELLED);
});

test('a statement comma-joined to a change request closes the ask, with or without approves', async (t) => {
  for (const humanQA of [undefined, [{ q: Q, askedAt: ASKED_AT, answers: ['A', 'B', 'C'], approves: ['A'] }]]) {
    const repos = makeRepos(t);
    const f = await floor(t, repos, humanQA && { card: { humanQA } });
    await desk(f, PARTIAL_PRAISE);
    assertClosedUnmerged(f, repos, PARTIAL_PRAISE);
  }
});

test('what the Boss records through answer_ask is the answer, even a plain question', async (t) => {
  for (const answer of [CHANGE, REAL_QUESTION]) {
    const repos = makeRepos(t);
    const f = await floor(t, repos);
    await bossRecords(f, answer);
    assertClosedUnmerged(f, repos, answer);
    assert.equal(f.get().humanQA[0].via, BOSS_CHAT_VIA);
    assert.doesNotMatch(String(f.get().notes), /Lime asked on the ask/);
  }
});

test('a real question keeps the merge ask open', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const action = f.get().approveAction;
  await desk(f, REAL_QUESTION);
  assert.equal(f.get().humanQA[0].a, undefined, 'the ask is still open');
  assert.deepEqual(f.get().approveAction, action);
  assert.equal(f.head(), repos.base);
  assert.match(f.bossMail()[0].body, /asked a question/);
});

test('a bare good merges; a good with a change request does not', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  await desk(f, 'good');
  assert.equal(f.head(), tip, 'good merges');

  const hedgedRepos = makeRepos(t);
  const g = await floor(t, hedgedRepos);
  await desk(g, HEDGED);
  assertClosedUnmerged(g, hedgedRepos, HEDGED);
});
