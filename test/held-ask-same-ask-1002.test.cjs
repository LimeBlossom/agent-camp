'use strict';
// Card task-20261224195745-1002: a cost yes settles only the ask it was given to, survives an infra hold, and a
// withdrawn held ask leaves the card's status alone.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const { test, Q } = require('../test-support/approved-merge-fixture.cjs');
const { breakTarget, fixTarget, scan } = require('../test-support/merge-infra-hold-fixture.cjs');
const { heldFloor, mergeAsks, ago, COST_Q, HOUR } = require('../test-support/held-ask-fixture.cjs');

/** The held ask asks something else: a yes to the cost question is no answer to it. */
for (const [what, other] of [
  ['carries no Token cost', {}],
  ['offers other labels', { answers: ['Keep', 'Cut'], approves: ['Keep'], tokensAsk: true }]
]) {
  test(`a held ask that ${what} still reaches Lime after a cost yes`, async (t) => {
    const f = await heldFloor(t);
    f.hive.patchTask('c', { heldAsk: { ...f.get().heldAsk, entry: { q: Q, askedAt: ago(HOUR), askedBy: 'god-1', ...other } } });
    f.answer('Approve', COST_Q);
    await f.drive();
    assert.equal(f.head(), f.before, 'nothing merges');
    assert.equal(mergeAsks(f).length, 1, 'the other question reaches ASK ME');
    assert.equal(f.openAsks().length, 1);
  });
}

test('a cost yes survives an infra hold: the merge lands once the target is fixed, on no answer Lime did not give', async (t) => {
  const f = await heldFloor(t);
  breakTarget(f.repos);
  f.answer('Approve', COST_Q);
  await f.drive();
  assert.ok(f.get().approveAction?.infraHold, 'the merge is held on the target');
  const answered = f.get().humanQA;
  assert.equal(answered.length, 1, 'no ask and no answer written for Lime');
  assert.equal(f.get().limeApproval?.answeredAt, answered[0].answeredAt, 'the yes is carried as of the time Lime gave it');
  fixTarget(f.repos);
  await scan(f, Date.now() + HOUR);
  assert.equal(f.head(), f.tip, 'the approval carries the merge');
  assert.equal(f.get().status, 'done');
  assert.deepEqual(f.get().humanQA, answered);
});

test('withdrawing only a held ask leaves a card blocked for another reason blocked', async (t) => {
  const review = { by: 'lime', at: ago(HOUR) };
  const f = await heldFloor(t, { card: { status: 'blocked', humanQA: [], review } });
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', withdrawAsk: { reason: 'not needed' } });
  assert.equal(out.ok, true, out.reason);
  assert.equal(f.get().heldAsk, undefined);
  assert.equal(f.get().status, 'blocked');
  assert.deepEqual(f.get().review, review);
});
