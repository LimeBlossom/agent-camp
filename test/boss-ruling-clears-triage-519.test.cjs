'use strict';

/**
 * Card 519: a Boss ruling on a held card (a Boss notesAppend or briefAppend, or triageResolved: true)
 * clears its bossTriage entry, so boss-tasks.md and the compaction digest stop listing it. A later
 * send-back or gate decline writes a fresh entry.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { renderBossDecisionView } = loadTs('src/main/taskViews.ts');
const { openBossHolds } = loadTs('src/shared/bossHold.ts');
const { dispatcherEditRefusal } = loadTs('src/shared/bossLane.ts');

const NOW = '2026-12-20T20:00:00Z';
const hold = { at: '2026-12-20T10:00:00Z', reason: 'needs a ruling' };
const card = (id, extra = {}) => ({ id, title: 'T ' + id, assignee: 'bulba', status: 'todo', dependsOn: [], bossTriage: hold, ...extra });
const patch = (tasks, body, sender = 'god', isBoss = true) => planTaskMessage({ act: 'task-patch', body, sender, isBoss, bossId: 'god', tasks, now: NOW });
const applied = (c, p) => ({ ...c, ...p.patch });
const listed = (c) => renderBossDecisionView({ tasks: [c], tasksPath: '/t' }).includes('`' + c.id + '`');
const digested = (c) => openBossHolds([c]).length > 0;

for (const [name, body] of [
  ['notesAppend', { id: 'a', notesAppend: 'Ruling: go with B' }],
  ['briefAppend', { id: 'a', briefAppend: 'Ruling: go with B' }],
  ['triageResolved', { id: 'a', triageResolved: true }]
]) {
  test('a Boss ' + name + ' clears the hold from boss-tasks.md and the digest', () => {
    const c = card('a');
    assert.equal(listed(c), true);
    assert.equal(digested(c), true);
    const p = patch([c], body);
    assert.equal(p.ok, true);
    const after = applied(c, p);
    assert.equal(after.bossTriage, undefined);
    assert.equal(after.triageResolved, undefined, 'the flag is not stored');
    assert.equal(listed(after), false);
    assert.equal(digested(after), false);
  });
}

test('a harness note, a worker note and a note on a Lime hold leave the hold', () => {
  const c = card('a');
  assert.equal(applied(c, patch([c], { id: 'a', notesAppend: 'x' }, 'harness', true)).bossTriage !== undefined, true);
  assert.equal(applied(c, patch([c], { id: 'a', notesAppend: 'x' }, 'bulba', false)).bossTriage !== undefined, true);
  const lime = card('a', { bossTriage: { ...hold, waitingOn: 'lime' } });
  assert.notEqual(applied(lime, patch([lime], { id: 'a', notesAppend: 'x' })).bossTriage, undefined);
});

test('a Pichu note and a Lime approval hold with no waitingOn leave the hold, and Pichu cannot send triageResolved', () => {
  const c = card('a');
  assert.notEqual(applied(c, patch([c], { id: 'a', notesAppend: 'routed' }, 'pichu', true)).bossTriage, undefined);
  const lime = card('a', { bossTriage: { ...hold, reason: "needs Lime's approval" } });
  assert.notEqual(applied(lime, patch([lime], { id: 'a', notesAppend: 'x' })).bossTriage, undefined);
  assert.match(dispatcherEditRefusal('task-patch', { id: 'a', triageResolved: true }), /triageResolved/);
});

test('a later send-back writes a fresh hold after a ruling cleared the old one', () => {
  const after = applied(card('a'), patch([card('a')], { id: 'a', notesAppend: 'ok' }));
  assert.equal(after.bossTriage, undefined);
  const again = { ...after, bossTriage: { at: NOW, reason: 'sent back' } };
  assert.equal(listed(again), true);
  assert.equal(digested(again), true);
});
