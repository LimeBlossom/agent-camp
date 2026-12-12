'use strict';
// Card 2504: a card whose testsReady is being run against the merge base carries a typed harness-check wait,
// so todo-nudge, the stall ladder and stuck-escalation (all fed by openCards) see no startable card for it.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { computeWaitingOn, isCardBlocked, cardColumn, waitLabel } = loadTs('src/shared/waitingOn.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { TodoNudger } = loadTs('src/main/todoNudge.ts');
const { baseCheckNotice, baseCheckWait } = loadTs('src/main/redOnBase.ts');

const SINCE = '2026-12-08T18:35:11-06:00';
const checking = { id: 'c1', assignee: 'tepig', status: 'doing', baseCheck: { by: 'tepig', since: SINCE } };

test('a pending base check is a typed harness-check wait on the card', () => {
  assert.deepEqual(computeWaitingOn(checking, [checking]), [{ kind: 'harness-check', check: 'red-on-base', since: SINCE }]);
  assert.equal(isCardBlocked(checking, [checking]), true);
  assert.equal(cardColumn(checking, [checking]), 'blocked');
  assert.match(waitLabel({ kind: 'harness-check', check: 'red-on-base', since: SINCE }), /red-on-base/);
});

test('a card without baseCheck has no harness-check wait', () => {
  const plain = { id: 'c2', assignee: 'tepig', status: 'doing' };
  assert.deepEqual(computeWaitingOn(plain, [plain]), []);
});

test('openCards (the feed of todo-nudge, the stall ladder and stuck-escalation) skips the checking card', () => {
  const other = { id: 'c3', assignee: 'tepig', status: 'todo' };
  assert.deepEqual(openCards('tepig', [checking]).map((c) => c.id), []);
  assert.deepEqual(openCards('tepig', [checking, other]).map((c) => c.id), ['c3']);
});

test('todo-nudge sends nothing while the only card is on a base check', () => {
  const sent = [];
  const pending = new Map();
  let seq = 0;
  const nudger = new TodoNudger({
    facts: (id) => ({ eligible: true, hasMail: false, cards: openCards(id, [checking]) }),
    nudge: (id, cards) => { sent.push(cards.map((c) => c.id)); return true; },
    ignored: () => {},
    scheduler: { set: (fn) => { const h = ++seq; pending.set(h, fn); return h; }, clear: (h) => { pending.delete(h); } }
  });
  nudger.noteHook('tepig', 'Stop');
  for (const [h, fn] of [...pending]) { pending.delete(h); fn(); }
  assert.deepEqual(sent, []);
});

test('baseCheckWait stores who is checked and since when', () => {
  assert.deepEqual(baseCheckWait('tepig', SINCE), { by: 'tepig', since: SINCE });
});

test('the one mail on an accepted testsReady says a base check runs and a fresh session follows', () => {
  const text = baseCheckNotice('c1');
  assert.match(text, /c1/);
  assert.match(text, /merge base/);
  assert.match(text, /fresh session/);
  assert.match(text, /end your turn|do not start/i);
});
