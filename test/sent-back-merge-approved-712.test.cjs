'use strict';
// Card task-20261222155619-712: the Boss asks to merge the head a card was sent back at. The ask takes the card from the
// worker, and Lime's yes to it both merges and closes. It used to merge and then refuse the close.
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { test, Q } = require('../test-support/approved-merge-fixture.cjs');
const { heldFloor, mergeAsks, ago, SAME, HOUR } = require('../test-support/held-ask-fixture.cjs');

const { sentBackUnanswered } = loadTs('src/main/sentBackWork.ts');

test('a released Boss ask of the sent-back head: Lime says yes, the merge lands and the card closes', async (t) => {
  const f = await heldFloor(t, { tokens: SAME, card: { assignee: 'w1', status: 'doing', humanQA: [] } });
  const at = ago(2 * HOUR);
  const held = { ...f.get().heldAsk, entry: { q: Q, askedAt: ago(HOUR), askedBy: 'god-1' }, sentBackMark: '0:' + at };
  f.hive.patchTask('c', { sentBackHead: { head: f.tip, at, by: 'god-1' }, heldAsk: held });
  await f.drive();
  assert.equal(mergeAsks(f).length, 1, 'the held ask goes out while the worker still holds the card');
  await f.answer('good', mergeAsks(f)[0].q);
  await f.idle();
  assert.equal(f.head(), f.tip, 'merged');
  assert.equal(f.get().status, 'done', f.get().notes);
});

for (const [when, answeredAt, unanswered] of [['after', '2026-12-02T00:00:00Z', false], ['before', '2026-11-30T00:00:00Z', true]]) {
  test(`Lime's yes to the sent-back head given ${when} the send-back ${unanswered ? 'does not answer' : 'answers'} it`, () => {
    const card = { id: 'c', sentBackHead: { head: 'a'.repeat(40), at: '2026-12-01T00:00:00Z', by: 'god-1' }, limeApproval: { head: 'a'.repeat(40), patchIds: [], answeredAt } };
    assert.equal(sentBackUnanswered({ appendLog() {} }, card, card), unanswered);
  });
}
