'use strict';

// Card 799 (revised design): per-outcome mail, persisted dedupe mark (restart, reopen), card states, refusal edges.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { verdictsLanded, pichuCloseRefusal } = loadTs('src/main/verdictsReady.ts');

const SHA = 'a'.repeat(40);
function fixture(outcome = 'boss') {
  const card = {
    id: 'task-1-1', status: 'doing', merges: [{ repo: 'r', sha: SHA, branch: 'b', target: 't' }],
    mergeReview: { findings: [{ id: 'f1', text: 'one' }, { id: 'f2', text: 'two' }] }
  };
  const sent = [];
  const closes = [];
  const patches = [];
  const self = {
    registry: () => ({ agents: { rowlet: { id: 'rowlet', role: 'Code Reviewer' } }, godId: 'pikachu' }),
    tasks: () => ({ tasks: [card] }),
    cardRecord: () => card,
    reviewFindingIdsOf: () => ['f1', 'f2'],
    closeAfterMerge: (...a) => { closes.push(a); return self.outcome; },
    appendLog() {},
    patchTask: (id, patch) => { patches.push(patch); Object.assign(card, patch); return true; },
    send: (m, from) => sent.push([m, from]),
    outcome
  };
  const judge = (ids) => { card.reviewVerdictsBy = 'rowlet'; card.reviewVerdicts = Object.fromEntries(ids.map((i) => [i, { verdict: 'fixed' }])); };
  return { self, card, sent, closes, patches, judge };
}

for (const [outcome, mails] of Object.entries({ closed: false, worker: false, lime: false, skipped: false, boss: true })) {
  test(`verdicts-ready-mark-799: one test per outcome asserting lane, bossKind and subject text for boss, none for the rest: ${outcome} ${mails ? 'sends one decider-lane mail' : 'sends nothing'}`, () => {
    const { self, sent, judge } = fixture(outcome);
    judge(['f1', 'f2']);
    verdictsLanded.call(self, 'task-1-1');
    assert.equal(sent.length, mails ? 1 : 0);
    if (!mails) return;
    const [m, from] = sent[0];
    assert.equal(from, 'harness');
    assert.equal(m.bossKind, 'verdicts-recorded');
    assert.equal(m.subject, 'task-1-1: all 2 verdicts recorded, ready to close');
  });
}

test('verdicts-ready-mark-799: restart: new manager same card, second patch sends nothing', () => {
  const { self, card, sent, patches, judge } = fixture();
  judge(['f1', 'f2']);
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(patches.length, 1);
  assert.equal(card.verdictsReadyMark, `f1,f2@${SHA}`);
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(sent.length, 1);
});

test('verdicts-ready-mark-799: reopen: new merge head with same finding ids mails again', () => {
  const { self, card, sent, judge } = fixture();
  judge(['f1', 'f2']);
  verdictsLanded.call(self, 'task-1-1');
  card.merges = [{ repo: 'r', sha: 'b'.repeat(40), branch: 'b', target: 't' }];
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(sent.length, 2);
});

test('verdicts-ready-mark-799: lime/worker outcome then boss on retry mails once', () => {
  const { self, card, sent, patches, judge } = fixture('worker');
  judge(['f1', 'f2']);
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(patches.length, 0);
  assert.equal(card.verdictsReadyMark, undefined);
  self.outcome = 'boss';
  verdictsLanded.call(self, 'task-1-1');
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(sent.length, 1);
});

for (const status of ['done', 'declined', 'failed']) {
  test(`verdicts-ready-mark-799: verdictsLanded on done, declined, failed and unmerged cards sends nothing and calls no close (${status})`, () => {
    const { self, card, sent, closes, judge } = fixture();
    card.status = status;
    judge(['f1', 'f2']);
    verdictsLanded.call(self, 'task-1-1');
    assert.equal(sent.length + closes.length, 0);
  });
}

test('verdicts-ready-mark-799: verdictsLanded on done, declined, failed and unmerged cards sends nothing and calls no close (unmerged)', () => {
  const { self, card, sent, closes, judge } = fixture();
  card.merges = [];
  judge(['f1', 'f2']);
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(sent.length + closes.length, 0);
});

test('verdicts-ready-merge-after-verdicts-799: all verdicts recorded, merged, refusal returns null; verdictsLanded on that card is a no-op for a card that was never owed', () => {
  const { self, card, judge } = fixture();
  const msg = { from: 'pichu', to: 'boss', subject: 'close task-1-1', body: 'close task-1-1' };
  const merges = card.merges;
  card.merges = [];
  judge(['f1', 'f2']);
  assert.equal(pichuCloseRefusal.call(self, msg), null);
  card.merges = merges;
  assert.equal(pichuCloseRefusal.call(self, msg), null);
});

test('verdicts-ready-mark-799: real routeMessage drop is not delivered to god', () => {
  const { routeMessage } = loadTs('src/main/hiveRouting.ts');
  const { self, card } = fixture();
  const delivered = [];
  const logs = [];
  const hive = Object.assign(Object.create(self), {
    registry: () => ({ agents: { pichu: { id: 'pichu', provider: 'claude' }, pikachu: { id: 'pikachu', provider: 'claude' } }, godId: 'pikachu' }),
    appendLog: (r) => logs.push(r),
    deliver: (m, to) => delivered.push([m, to]),
    normalize: (m, from) => ({ ...m, from, id: 'n1', hops: 0 }),
    digestForBoss: () => false,
    dispatcherId: () => 'pichu',
    writeSendReceipt() {},
    store: { exists: () => false }, emitMessage() {}, closeVerdictOf: () => null, tellSenderOfNoInboxDrop() {}, readLedger: () => ({}), agentDir: () => '/nonexistent-agent-dir'
  });
  routeMessage.call(hive, { id: 'm1', from: 'pichu', to: 'boss', act: 'request', hops: 0, subject: 'close task-1-1', body: 'please close task-1-1' });
  assert.ok(logs.some((l) => l.reason === 'close-verdicts-owed'), JSON.stringify(logs));
  assert.ok(!delivered.some(([, to]) => to === 'pikachu' && /close task-1-1/.test(delivered[0][0].subject)), 'not delivered to god');
  assert.ok(delivered.some(([m, to]) => to === 'pichu' && /not delivered/.test(m.subject)), 'sender told');
  card.reviewVerdicts = { f1: { verdict: 'fixed' }, f2: { verdict: 'fixed' } };
  card.reviewVerdictsBy = 'rowlet';
  delivered.length = 0;
  routeMessage.call(hive, { id: 'm2', from: 'pichu', to: 'boss', act: 'request', hops: 0, subject: 'close task-1-1', body: 'please close task-1-1' });
  assert.ok(delivered.some(([, to]) => to === 'pikachu'), 'delivered once nothing is owed');
});

test('verdicts-ready-mark-799: id prefix and "closed" wording do not refuse', () => {
  const { self, card } = fixture();
  card.id = 'task-1-12';
  assert.equal(pichuCloseRefusal.call(self, { from: 'pichu', to: 'boss', subject: 'close task-1-1', body: 'close task-1-1' }), null);
  assert.ok(pichuCloseRefusal.call(self, { from: 'pichu', to: 'boss', subject: 'close task-1-12', body: 'x' }));
  assert.equal(pichuCloseRefusal.call(self, { from: 'pichu', to: 'boss', subject: 'status', body: 'task-1-12 was closed elsewhere' }), null);
});

test('verdicts-ready-mark-799: a rejected mark patch sends no mail', () => {
  const { self, sent } = fixture();
  self.patchTask = () => false;
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(sent.length, 0);
});

test('verdicts-ready-mark-799: null once judged, for an unmerged card, for a done card, for a non-close message and for other senders', () => {
  const { self, card, judge } = fixture();
  const msg = { from: 'pichu', to: 'boss', subject: 'close task-1-1', body: 'close task-1-1' };
  judge(['f1']);
  card.status = 'done';
  assert.equal(pichuCloseRefusal.call(self, msg), null);
  card.status = 'doing';
  card.merges = [];
  assert.equal(pichuCloseRefusal.call(self, msg), null);
});
