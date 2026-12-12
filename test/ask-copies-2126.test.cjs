'use strict';

// ASK ME copies (card task-20261206203718-2126): a question Lime answered settles every open copy of it,
// and answer_ask with askedAt answers only the entry it names. Seen on 2118: an identical 19:23 copy stayed
// open beside the 19:32 copy Lime had answered.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ASK_ANSWERS_DIR, writeAskAnswer, applyAskAnswers } = loadTs('src/main/askRelay.ts');
const { retireSupersededAsks } = loadTs('src/shared/taskLedger.ts');
const { withAnswer } = loadTs('src/shared/answerAsk.ts');
const { handleProposeMcpCall } = loadTs('src/main/cardProposals.ts');

const Q = 'Should the tests step of a felt or art card run at normal instead of hard?';
const OLD_ASK = '2026-12-06T19:23:45.000Z';
const NEW_ASK = '2026-12-06T19:32:04.000Z';
const ANSWERED = '2026-12-06T19:40:00.000Z';

const copies = () => [
  { q: Q, askedAt: OLD_ASK },
  { q: Q, askedAt: NEW_ASK }
];

function tmpHive(humanQA) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ask-copies-'));
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'c', title: 'C', status: 'blocked', humanQA }] }));
  return { dir, hiveRoot };
}
const readQA = (hiveRoot) => JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')).tasks[0].humanQA;

/** A harness stand-in that writes patches to the temp tasks.json, as HiveManager.patchTask does. */
function deps(hiveRoot) {
  return {
    tasks: () => JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')),
    patchTask: (id, patch) => {
      const ledger = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'));
      ledger.tasks = ledger.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
      fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify(ledger));
      return true;
    },
    routeAnswer: () => {},
    reject: () => {}
  };
}

test('answering the newer copy of an open ask settles the identical older copy with the same answer', () => {
  const { dir, hiveRoot } = tmpHive(copies());
  try {
    const q = writeAskAnswer(hiveRoot, { cardId: 'c', answer: 'B' }, 'boss', new Date(ANSWERED));
    assert.equal(q.ok, true, q.error);
    assert.equal(applyAskAnswers(hiveRoot, deps(hiveRoot)), 1);
    const qa = readQA(hiveRoot);
    assert.equal(qa[1].a, 'B', 'the newer copy is answered');
    assert.equal(qa[0].a, 'B', 'the identical older copy is answered too, not left open');
    assert.equal(qa[0].answeredAt, qa[1].answeredAt);
  } finally { rmTree(dir); }
});

test('answer_ask with askedAt answers only the entry it names and leaves the other copy open', () => {
  const { dir, hiveRoot } = tmpHive(copies());
  try {
    const q = writeAskAnswer(hiveRoot, { cardId: 'c', answer: 'A', askedAt: OLD_ASK }, 'boss', new Date(ANSWERED));
    assert.equal(q.ok, true, q.error);
    assert.equal(applyAskAnswers(hiveRoot, deps(hiveRoot)), 1);
    const qa = readQA(hiveRoot);
    assert.equal(qa[0].a, 'A', 'the entry named by askedAt is answered');
    assert.equal(qa[1].a, undefined, 'the other copy is not answered by a targeted answer');
    assert.equal(qa[1].dismissedAt, undefined);
  } finally { rmTree(dir); }
});

test('answer_ask with askedAt that names no open entry is refused and queues nothing', () => {
  const { dir, hiveRoot } = tmpHive(copies());
  try {
    const q = writeAskAnswer(hiveRoot, { cardId: 'c', answer: 'A', askedAt: '2026-12-01T00:00:00.000Z' }, 'boss');
    assert.equal(q.ok, false);
    assert.match(q.error, /askedAt/);
    const dir2 = path.join(hiveRoot, ASK_ANSWERS_DIR);
    assert.equal(fs.existsSync(dir2) ? fs.readdirSync(dir2).length : 0, 0);
  } finally { rmTree(dir); }
});

test('the camp-propose answer_ask has no askedAt: an untargeted answer settles every identical open copy', () => {
  const { dir, hiveRoot } = tmpHive(copies());
  try {
    const res = handleProposeMcpCall('answer_ask', { cardId: 'c', answer: 'A', askedAt: OLD_ASK }, { hiveRoot, cwd: '/src/a' });
    assert.equal(res.isError, undefined, JSON.stringify(res));
    const relay = JSON.parse(fs.readFileSync(path.join(hiveRoot, ASK_ANSWERS_DIR, fs.readdirSync(path.join(hiveRoot, ASK_ANSWERS_DIR))[0]), 'utf8'));
    assert.equal(relay.askedAt, undefined, 'the tool takes no askedAt; the relay is untargeted');
  } finally { rmTree(dir); }
});

test('a stale identical copy already on the ledger is settled with the answer of the newer copy', () => {
  const qa = [
    { q: Q, askedAt: OLD_ASK },
    { q: Q, askedAt: NEW_ASK, a: 'B', answeredAt: ANSWERED }
  ];
  const out = retireSupersededAsks({ id: 'c', humanQA: qa }, ANSWERED);
  assert.equal(out.card.humanQA[0].a, 'B');
  assert.equal(out.card.humanQA[0].answeredAt, ANSWERED);
  assert.equal(out.card.humanQA[0].dismissedAt, undefined, 'settled as answered, not dismissed');
});

test('a fresh ask re-asked after an answer stays open', () => {
  const qa = [
    { q: Q, askedAt: OLD_ASK, a: 'A', answeredAt: '2026-12-06T20:00:00.000Z' },
    { q: Q, askedAt: '2026-12-06T21:00:00.000Z' }
  ];
  const out = retireSupersededAsks({ id: 'c', humanQA: qa }, ANSWERED);
  assert.equal(out.card.humanQA[1].a, undefined);
  assert.equal(out.card.humanQA[1].dismissedAt, undefined);
});

test('the desktop and phone answer (withAnswer) settles identical open copies and leaves dismissed ones alone', () => {
  const open = { q: Q, askedAt: NEW_ASK };
  const qa = [
    { q: Q, askedAt: OLD_ASK },
    { q: Q, askedAt: '2026-12-06T19:30:00.000Z', dismissedAt: '2026-12-06T19:31:00.000Z' },
    open
  ];
  const out = withAnswer(qa, open, 'B', ANSWERED);
  assert.equal(out[0].a, 'B', 'identical open copy is answered');
  assert.equal(out[1].a, undefined, 'a dismissed copy is not answered');
  assert.ok(out[1].dismissedAt);
  assert.equal(out[2].a, 'B');
});
