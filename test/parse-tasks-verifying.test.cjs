'use strict';
// Desktop parseTasks must keep verifying/approveAction so the shared column logic sees them.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');

function load() {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  try { return loadTs('src/renderer/src/components/TasksKanban.tsx').parseTasks; } finally { delete globalThis.window; }
}

test('parseTasks keeps a verifying card verifying', () => {
  const parseTasks = load();
  const raw = { tasks: [{ id: 'v1', title: 'V', status: 'doing', assignee: 'ada', verifying: { branch: 'b', since: '2026-12-10T00:00:00Z' } }] };
  const [card] = parseTasks(raw);
  assert.deepEqual(card.verifying, { branch: 'b', since: '2026-12-10T00:00:00Z' });
  assert.ok(computeWaitingOn(card, [card]).some((w) => w.kind === 'verifying'));
});

test('parseTasks keeps approveAction and drops non-object values', () => {
  const parseTasks = load();
  const act = { q: 'merge?', branch: 'b' };
  const cards = parseTasks({ tasks: [
    { id: 'a', title: 'A', approveAction: act },
    { id: 'b', title: 'B', approveAction: 'junk', verifying: 'junk' }
  ] });
  assert.deepEqual(cards[0].approveAction, act);
  assert.equal('approveAction' in cards[1], false);
  assert.equal('verifying' in cards[1], false);
});
