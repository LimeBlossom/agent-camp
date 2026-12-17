'use strict';

// Card 799: the last owed verdict on a merged card mails the Boss once (or closes in the harness), and Pichu's
// close request for a card that still owes verdicts is not delivered to the Boss.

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
    closeAfterMerge: (...a) => { closes.push(a); return outcome; },
    appendLog() {},
    patchTask: (id, patch) => { patches.push(patch); Object.assign(card, patch); return true; },
    send: (m, from) => sent.push([m, from])
  };
  const judge = (ids) => { card.reviewVerdictsBy = 'rowlet'; card.reviewVerdicts = Object.fromEntries(ids.map((i) => [i, { verdict: 'fixed' }])); };
  return { self, card, sent, closes, patches, judge };
}

test('verdicts-ready-close-799: no mail after 1 of 2, exactly one after 2', () => {
  const { self, sent, judge } = fixture();
  judge(['f1']);
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(sent.length, 0);
  judge(['f1', 'f2']);
  verdictsLanded.call(self, 'task-1-1');
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0].bossKind, 'verdicts-recorded');
  assert.equal(sent[0][0].to, 'pikachu');
  assert.match(sent[0][0].subject, /all 2 verdicts recorded, ready to close/);
});

test('799: a harness close sends no mail', () => {
  const { self, sent, closes, judge } = fixture('closed');
  judge(['f1', 'f2']);
  verdictsLanded.call(self, 'task-1-1');
  assert.equal(closes.length, 1);
  assert.equal(sent.length, 0);
});

test('verdicts-ready-close-799: refused while owed; null once judged, for other senders and for a non-close message', () => {
  const { self, judge } = fixture();
  const msg = { from: 'pichu', to: 'boss', subject: 'close task-1-1', body: 'please close task-1-1' };
  judge(['f1']);
  assert.match(pichuCloseRefusal.call(self, msg) ?? '', /harness sends Pikachu the close/);
  assert.equal(pichuCloseRefusal.call(self, { ...msg, from: 'rowlet' }), null);
  assert.equal(pichuCloseRefusal.call(self, { ...msg, subject: 'status', body: 'task-1-1 is running' }), null);
  judge(['f1', 'f2']);
  assert.equal(pichuCloseRefusal.call(self, msg), null);
});
