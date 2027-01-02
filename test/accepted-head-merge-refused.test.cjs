'use strict';

// Card camp-owed-question-review-loop, send-back 2: a card that owes nothing, with an accepted head whose auto-merge
// is refused, is held for the Boss with its accept. It is not bounced to its worker or the pool for another done.

const test = require('node:test');
const assert = require('node:assert/strict');
const { floor, quiet, ID } = require('../test-support/reviewer-closeout-2441-fixture.cjs');

test('a refused auto-merge of an accepted head holds for the Boss and keeps the accept', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done();
  await f.waitReview();
  // The accept is recorded and its review card closed; the merge that should close the card is then refused.
  const review = f.openReview().id;
  f.hive.writeTasks(f.hive.tasks().tasks.map((c) => {
    if (c.id === review) return { ...c, status: 'done' };
    return c.id === ID ? { ...c, review: undefined, reviewPassed: { head }, reviewHistory: [{ round: 1, verdict: 'accept', head, by: 'sprig', at: new Date().toISOString() }] } : c;
  }));
  assert.equal(f.card().reviewHistory?.at(-1)?.verdict, 'accept', 'seeded accept');
  assert.equal(f.openReview(), undefined);
  const route = f.hive.routeReviewWait(ID, { cause: 'auto-merge-refused', reason: 'merge failed', head });
  await quiet(f);

  assert.equal(route, 'boss');
  assert.equal(f.card().bossTriage?.waitingOn, 'boss');
  assert.equal(f.card().reviewPassed?.head, head);
  assert.equal(f.reviewCards().length, 1);
});
