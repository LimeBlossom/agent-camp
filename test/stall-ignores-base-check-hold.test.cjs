const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { noProgressPendingWork, campHeldCardIds } = loadTs('src/main/quotaWatch.ts');
const { stallGate } = loadTs('src/main/stallLadder.ts');

const card = (extra = {}) => ({ id: 'c1', title: 't', status: 'doing', assignee: 'w1', dependsOn: [], ...extra });

// The stall row's path: pending work -> stallGate. quiet = the "answered its nudge with no work" Boss mail fires; ladderPending = a nudge rung is due.
function gate(tasks, hive = {}, restart = false) {
  const pending = noProgressPendingWork('w1', tasks, [], new Set(), campHeldCardIds('w1', tasks, hive, restart));
  return { pending, ...stallGate({ pending, isBoss: false, live: true, nudgedKey: undefined, pendingKey: pending ? pending.taskIds.join(',') : '', atRest: () => true, answered: () => true }) };
}

test('a card with an open baseCheck gets no nudge and no Boss mail', () => {
  const g = gate([card({ baseCheck: { by: 'w1', since: 'x' } })]);
  assert.equal(g.pending, null);
  assert.equal(g.quiet, false);
  assert.ok(!g.ladderPending);
});

test('an in-memory base-check hold (no persisted baseCheck) is Camp-held', () => {
  const g = gate([card()], { redOnBasePending: new Map([['c1', 'w1']]) });
  assert.equal(g.pending, null);
  assert.equal(g.quiet, false);
});

test('a hold on another worker does not hide this one', () => {
  assert.deepEqual(gate([card()], { redOnBasePending: new Map([['c1', 'w2']]) }).pending, { taskIds: ['c1'], messageIds: [] });
});

test('a queued suite, an open review card and a checkpoint restart each count as Camp holding', () => {
  assert.equal(gate([card()], { queuedBranchCards: new Map([['c1\0b', { cardId: 'c1' }]]) }).pending, null);
  assert.equal(gate([card()], { openReviewCardsOf: (id) => (id === 'c1' ? [{ id: 'r1' }] : []) }).pending, null);
  assert.equal(gate([card()], {}, true).pending, null);
});

test('once the hold resolves (baseCheck cleared), a quiet spell nudges and mails as before', () => {
  const held = gate([card({ baseCheck: { by: 'w1', since: 'x' } })]);
  assert.equal(held.quiet, false);
  const released = gate([card()], { redOnBasePending: new Map(), queuedBranchCards: new Map(), openReviewCardsOf: () => [] });
  assert.deepEqual(released.pending, { taskIds: ['c1'], messageIds: [] });
  assert.equal(released.quiet, true);
});

test('a held card does not hide another card of the same worker', () => {
  const tasks = [card({ baseCheck: { by: 'w1', since: 'x' } }), card({ id: 'c2' })];
  assert.deepEqual(noProgressPendingWork('w1', tasks, []), { taskIds: ['c2'], messageIds: [] });
});
