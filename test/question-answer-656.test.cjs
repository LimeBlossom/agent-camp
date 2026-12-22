'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');
const { makeRepos, floor, git, Q } = require('../test-support/approved-merge-fixture.cjs');

const { classifyApproveAnswer } = loadTs('src/main/approvedMerge.ts');
const { answerAsk } = loadTs('src/shared/answerAsk.ts');
const { hasOpenAsk } = loadTs('src/shared/openAsk.ts');
const { writeAskAnswer, applyAskAnswers } = loadTs('src/main/askRelay.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');

const QUESTION = 'What other considerations were decided against?';
const ASKED_AT = '2026-11-12T00:00:00Z';
const RW_Q = 'Review wait: ok?';

// The four ask shapes a question can land on (card 656).
const SHAPES = {
  'approveAction merge': { q: Q, opts: {} },
  'yes_no': { q: 'Q?', opts: { action: null, card: { humanQA: [{ q: 'Q?', askedAt: ASKED_AT, answers: 'yes_no' }] } } },
  'review-wait Yes/No': { q: RW_Q, opts: { action: null, card: { review: { by: 'lime', type: 'merge' }, humanQA: [{ q: RW_Q, askedAt: ASKED_AT, answers: ['Yes', 'No'] }] } } },
  'option labels': { q: Q, opts: { card: { humanQA: [{ q: Q, askedAt: ASKED_AT, answers: ['Ship', 'Hold'], approves: ['Ship'] }] } } },
};

/** The desktop and task-card intake: answerAsk over the floor's ledger and router, as OpenAskAnswer wires it. */
async function desk(f, text, q = Q) {
  const card = f.get();
  const open = card.humanQA.find((e) => e.q === q && !e.a && !e.dismissedAt);
  assert.ok(open, `an open ask "${q}" to answer`);
  return answerAsk({
    patchTask: async (id, patch) => ({ ok: f.hive.patchTask(id, patch) }),
    humanAnswer: async (id, qq, a) => { f.routed = f.hive.routeHumanAnswer(id, qq, a); return f.routed; },
  }, card, open, text);
}

/** The phone intake: POST /api/answer on a phone server whose deps are the floor's ledger and router. */
function phoneAnswer(f, body) {
  let handler;
  const deps = {
    token: () => 'tok',
    state: () => ({ agents: [] }),
    tasks: () => f.hive.tasks(),
    patchTask: (id, patch) => f.hive.patchTask(id, patch),
    sendToGod: () => { throw new Error('routeAnswer is wired'); },
    routeAnswer: (id, q, a) => { f.hive.routeHumanAnswer(id, q, a); },
    enqueue: () => true,
    roots: () => [],
  };
  const originalCreate = http.createServer, originalInterfaces = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    Object.assign(req, { url: '/api/answer', method: 'POST', headers: { authorization: 'Bearer tok' } });
    req.destroy = () => reject(new Error('request destroyed'));
    handler(req, { writeHead() {}, setHeader() {}, end(raw) { try { resolve(JSON.parse(raw)); } catch (e) { reject(e); } } });
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
}

/** The ask_lime relay intake: a queued answer file applied by applyAskAnswers on the floor's hive. */
async function relayAnswer(f, answer) {
  const hiveRoot = path.join(f.home, 'hive');
  await f.hive.flushWrites();
  const w = writeAskAnswer(hiveRoot, { cardId: 'c', answer }, '/src/outside');
  assert.equal(w.ok, true, w.error);
  return applyAskAnswers(hiveRoot, {
    tasks: () => f.hive.tasks(),
    patchTask: (id, patch) => f.hive.patchTask(id, patch),
    routeAnswer: (id, q, a) => { f.hive.routeHumanAnswer(id, q, a); },
    reject: (_r, reason) => { throw new Error(`rejected: ${reason}`); },
  });
}

/** The question left `q`'s entry open and untouched, noted it on the card, and mailed the Boss once. */
function assertQuestionHeld(f, q, entries) {
  const c = f.get();
  const e = c.humanQA.find((x) => x.q === q && !x.dismissedAt && x.a === undefined);
  assert.ok(e, 'the ask entry is still open');
  assert.equal(e.answeredAt, undefined, 'no answeredAt written');
  assert.equal(hasOpenAsk(c), true, 'hasOpenAsk holds');
  assert.equal(c.humanQA.length, entries, 'no new ask');
  assert.match(String(c.notes), /What other considerations were decided against\?/, 'the question is noted on the card');
  const boss = f.bossMail();
  assert.equal(boss.length, 1, 'the Boss is mailed once');
  assert.match(JSON.stringify(boss[0]), /asked a question/);
  assert.equal(f.hive.inbox('w1').length, 0, 'the worker is not mailed');
  return c;
}

test('questions classify apart from a plain no', () => {
  for (const a of [QUESTION, 'why is it red', 'should it be longer', 'is it ready?']) assert.equal(classifyApproveAnswer(a), 'question', a);
  for (const a of ['no', 'not yet', 'No, but make it red']) assert.equal(classifyApproveAnswer(a), 'ambiguous', a);
  assert.equal(classifyApproveAnswer('make the tail longer'), 'change');
  for (const a of ["can't merge, fix the tail", 'should not merge', "shouldn't merge", 'cannot merge yet']) assert.equal(classifyApproveAnswer(a), 'change', a);
  assert.equal(classifyApproveAnswer("can't we merge?"), 'question');
});

for (const [shape, { q, opts }] of Object.entries(SHAPES)) {
  test(`a question on a ${shape} ask is never recorded: the ask stays open and the Boss is mailed once`, async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos, opts);
    const before = f.get();
    await desk(f, QUESTION, q);
    await f.idle();
    const c = assertQuestionHeld(f, q, before.humanQA.length);
    assert.deepEqual(c.approveAction, before.approveAction, 'the merge action is untouched');
    assert.equal(git('-C', repos.repo, 'rev-parse', 'HEAD'), repos.base, 'nothing merged');
  });
}

test('a question from the phone leaves the merge ask open and mails the Boss once', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  assert.deepEqual(await phoneAnswer(f, { taskId: 'c', q: Q, text: QUESTION }), { ok: true });
  await f.idle();
  assertQuestionHeld(f, Q, 1);
});

test('a question relayed by ask_lime leaves the merge ask open and mails the Boss once', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  assert.equal(await relayAnswer(f, QUESTION), 1);
  await f.idle();
  assertQuestionHeld(f, Q, 1);
});

test('a question leaves an answered entry with the same q untouched', async (t) => {
  const repos = makeRepos(t);
  const answered = { q: Q, askedAt: '2026-11-11T00:00:00Z', a: 'earlier reply', answeredAt: '2026-11-11T01:00:00Z' };
  const f = await floor(t, repos, { card: { humanQA: [answered, { q: Q, askedAt: ASKED_AT }] } });
  await desk(f, QUESTION);
  await f.idle();
  const c = assertQuestionHeld(f, Q, 2);
  assert.deepEqual(c.humanQA[0], answered, 'the answered entry keeps its answer');
});

test('a good after a question still merges on the open merge ask', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const branchHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  await desk(f, QUESTION);
  await desk(f, 'good');
  await f.idle();
  assert.equal(f.head(), branchHead, 'the target fast-forwarded to the branch tip');
});

test('a change request after a question still goes to the worker', async (t) => {
  const repos = makeRepos(t);
  const q = 'Colour?';
  const f = await floor(t, repos, { action: null, card: { result: undefined, notes: 'working', humanQA: [{ q, askedAt: ASKED_AT }] } });
  await desk(f, QUESTION, q);
  await desk(f, 'make the tail longer', q);
  await f.idle();
  assert.equal(f.get().humanQA[0].a, 'make the tail longer', 'the change request is the recorded answer');
  assert.equal(f.routed.assignee, 'w1', 'the router sent the change request to the worker');
  const mail = f.hive.inbox('w1');
  assert.equal(mail.length, 1, 'the worker is mailed once');
  assert.match(mail[0].body, /make the tail longer/);
  assert.doesNotMatch(mail[0].body, /What other considerations/, 'the question went to the Boss, not the worker');
});

test('an instruction on a yes_no ask reaches the Boss, not the worker', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, SHAPES.yes_no.opts);
  await desk(f, 'use the blue one instead', 'Q?');
  assert.equal(f.get().humanQA[0].a, 'use the blue one instead');
  assert.equal(f.hive.inbox('w1').length, 0);
  assert.equal(f.bossMail().length, 1);
});

test('a re-ask never renders an empty assignee', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { assignee: '' } });
  f.answer('not yet');
  assert.equal(f.hive.routeReviewWait('c', { cause: 'ambiguous-approve', reason: 'r' }), 'lime');
  const asks = f.get().humanQA.filter((e) => /Why it needs you:/.test(e.q));
  assert.equal(asks.length, 1, 'the re-ask exists');
  assert.match(asks[0].q, /send it back to (w1|the Boss)\./);
  for (const e of f.get().humanQA) assert.doesNotMatch(e.q, /back to \./);
});

test('a question on a review-wait ask keeps the wait: revalidateReviewWait keeps it', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, SHAPES['review-wait Yes/No'].opts);
  await desk(f, 'why did you pick X?', RW_Q);
  const c = f.get();
  assert.equal(c.humanQA[0].a, undefined, 'the ask is still open');
  assert.ok(f.hive.validReviewWait(c), 'the review wait still holds');
  assert.equal(f.hive.revalidateReviewWait('c', 'test'), 'kept');
  assert.equal(f.get().status, 'blocked');
});
