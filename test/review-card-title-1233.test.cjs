'use strict';

// Card 1233: a review card is titled from its parent's title; a done with no recorded head says "commit not recorded", never "no code".

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { openReviewCard } = loadTs('src/main/hiveReview.ts');

const HEAD = 'c46ecf0d1234567890abcdef1234567890abcdef';

function fakeManager(src) {
  const writes = { tasks: null, patches: [], logs: [] };
  const mgr = {
    noReviewerMailed: false,
    reviewLedger: () => [src],
    cardRecord: () => src,
    openReviewCardsOf: () => [],
    reviewerLive: () => true,
    reviewerId: () => 'sprig',
    harnessCardId: () => 'rv-1233',
    writeTasks: (tasks) => { writes.tasks = tasks; },
    patchTask: (id, patch) => { writes.patches.push({ id, patch }); },
    appendLog: (e) => { writes.logs.push(e); },
    send: () => {},
    registry: () => ({ agents: [] }),
    bossId: () => 'boss',
  };
  return { mgr, writes };
}

const PARENT = { id: 'demake-1-rules', title: '  Demake 1 rules  ', project: 'PokeCamp', status: 'doing', steps: [{ title: 'work', kind: 'code' }] };

test('a parent with no recorded head is titled from the parent, and never says "no code"', () => {
  const { mgr, writes } = fakeManager(PARENT);
  const id = openReviewCard.call(mgr, PARENT.id, { done: { from: 'piplup', subject: 'done', body: 'no branch' } });
  assert.equal(id, 'rv-1233');
  const card = writes.tasks.find((t) => t.id === id);
  assert.equal(card.title, 'Review: Demake 1 rules (round 1)');
  assert.ok(card.title.includes('Demake 1 rules'), 'title names the parent work');
  assert.ok(!card.title.includes('no code'), 'title does not say no code');
  assert.ok(!card.description.includes('no code'), 'description does not say no code');
  assert.match(card.description, /commit not recorded/);
  assert.match(card.description, /demake-1-rules/);
  assert.equal(card.reviewOf.head, undefined, 'no head in reviewOf when none was recorded');
  assert.equal(card.reviewOf.card, PARENT.id);
});

test('a parent with a recorded head shows the short sha in the description, and the title names the parent', () => {
  const { mgr, writes } = fakeManager(PARENT);
  const id = openReviewCard.call(mgr, PARENT.id, { head: HEAD, branch: 'piplup/demake-1-rules', repo: 'munder-difflin', target: 'lime/local', done: { from: 'piplup', subject: 'done', body: 'ok' } });
  const card = writes.tasks.find((t) => t.id === id);
  assert.equal(card.title, 'Review: Demake 1 rules (round 1)');
  assert.match(card.description, /at c46ecf0,/, 'the Boss reads the short sha in the first description line');
  assert.equal(card.reviewOf.head, HEAD, 'reviewOf keeps the full head');
  assert.ok(!card.title.includes('@'), 'the old "@ sha" title form is gone');
});
