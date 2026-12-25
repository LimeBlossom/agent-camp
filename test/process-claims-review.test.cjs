'use strict';

// The review-side process claims: each test runs the code its *_CLAIM sentence describes. Which texts must state them,
// and that nothing restates them, is checked in process-claims.test.cjs.

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const HARM = require('../test-support/camp-harm.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { floor, planPoolClaim, quiet, ID, TOKENS } = require('../test-support/reviewer-closeout-2441-fixture.cjs');

const { SEND_BACK_POOL_CLAIM } = loadTs('src/main/hiveRework.ts');
const { LEFTOVERS_CLAIM, LEFTOVER_NOTES_CLAIM } = loadTs('src/main/hiveReview.ts');
const { UNJUDGED_CLAIM } = loadTs('src/main/taskPatchGates.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

async function sentBack(t, card) {
  const f = await floor(t, { card });
  f.done();
  await f.waitReview();
  f.report(f.sendBack());
  await f.settled(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  await quiet(f);
  return f.card();
}

test('SEND_BACK_POOL_CLAIM: a send_back pools a pool card and a direct one alike, and the last worker is picked first', async (t) => {
  assert.match(SEND_BACK_POOL_CLAIM, /returns the card to the pool, last worker preferred/);
  for (const assignment of ['pool', undefined]) {
    const c = await sentBack(t, assignment ? { assignment } : {});
    assert.deepEqual([c.assignment, c.assignee || '', c.status], ['pool', '', 'todo'], 'assigned as ' + assignment);
    const idle = (id) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'] });
    const pick = planPoolClaim([c], { workers: [idle('w0'), idle('w1')] });
    assert.match(JSON.stringify(pick), /"w1"/, 'the last worker is picked over w0');
    assert.doesNotMatch(JSON.stringify(pick), /"w0"/);
  }
});

test('SEND_BACK_POOL_CLAIM: a directly assigned card the pool cannot claim stays with its worker', async (t) => {
  assert.match(SEND_BACK_POOL_CLAIM, /a directly assigned card the pool cannot claim stays with its worker$/);
  const c = await sentBack(t, { steps: [{ title: 'work', kind: 'visual-judgment' }] });
  assert.equal(c.assignee, 'w1');
  assert.notEqual(c.assignment, 'pool');
});

async function acceptedWith(t, card, leftover) {
  const f = await floor(t, { card });
  f.done();
  await f.waitReview();
  f.report(f.accept({ leftovers: [{ title: 'Tidy the loader', scenario: 'an empty file returns the wrong flag', ...leftover }] }));
  await f.settled(() => f.card().status === 'done', 'the close');
  await quiet(f);
  return { filed: f.ledger().filter((c) => c && c.title === 'Tidy the loader'), notes: String(f.card().notes) };
}

test('LEFTOVERS_CLAIM and LEFTOVER_NOTES_CLAIM: a leftover becomes a low-priority pool card; the two exceptions go in the notes', async (t) => {
  assert.equal(LEFTOVERS_CLAIM, 'leftovers become low-priority pool cards');
  assert.match(LEFTOVER_NOTES_CLAIM, /^a leftover card's own leftovers, and a PokeCamp code leftover with no stated harm, go in the reviewed card's notes/);
  const { filed } = await acceptedWith(t, {}, HARM);
  assert.deepEqual(filed.map((c) => [c.assignment, c.assignee || '', c.priority, c.status, c.leftoverOf]), [['pool', '', 'low', 'todo', ID]]);
  for (const [card, leftover] of [[{ leftoverOf: 'task-parent' }, HARM], [{}, {}]]) {
    const r = await acceptedWith(t, card, leftover);
    assert.equal(r.filed.length, 0, JSON.stringify(card));
    assert.match(r.notes, /Tidy the loader/);
  }
});

test('UNJUDGED_CLAIM: only the reviewer\'s verdicts let a card with findings close, unless merge is false', () => {
  assert.match(UNJUDGED_CLAIM, /^Merge-review verdicts are the reviewer's to set; a close over unjudged findings is refused$/);
  const close = (body = {}, card = {}) => {
    const c = { id: 'c1', status: 'blocked', project: 'PokeCamp', assignee: 'w', tokens: TOKENS, merges: [{ sha: 'abcdef1234567890', repo: '/r', target: 'lime/local' }], ...card };
    return planTaskMessage({ act: 'task-patch', sender: 'boss', isBoss: true, tasks: [c], now: 'n', reviewerId: 'rev', reviewFindingIds: () => ['abcdef123#1'], body: { id: 'c1', status: 'done', ...body } });
  };
  const verdicts = { reviewVerdicts: { 'abcdef123#1': 'fixed' } };
  assert.match(close().reason, /abcdef123#1/, 'unjudged');
  assert.equal(close(verdicts).ok, false, 'the Boss\'s own verdicts do not count');
  assert.equal(close({}, { ...verdicts, reviewVerdictsBy: 'rev' }).ok, true, 'the reviewer judged it');
  assert.equal(close({ merge: false }).ok, true, 'dropped without a merge');
});
