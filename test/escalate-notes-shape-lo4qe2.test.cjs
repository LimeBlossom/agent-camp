'use strict';

// Card lo4qe2: an escalation writes a note onto the card. A card whose notes are a list keeps its content (the note joins
// the list), and any other non-text notes are left as they are rather than overwritten by the escalation line.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-10T12:00:00Z';
const card = (notes) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...(notes === undefined ? {} : { notes }) });
const escalate = (c) => planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, tasks: [c], now: NOW, body: { id: 'c1', escalate: { reason: 'a strong model is not enough' } } });

test('escalating a card with text notes appends the line after them', () => {
  const p = escalate(card('earlier note'));
  assert.equal(p.ok, true, p.reason);
  assert.match(p.patch.notes, /^earlier note\n/);
  assert.match(p.patch.notes, /a strong model is not enough/);
});

test('escalating a card with no notes starts them with the line', () => {
  const p = escalate(card());
  assert.equal(p.ok, true, p.reason);
  assert.match(p.patch.notes, /a strong model is not enough/);
});

test('escalating a card whose notes are a list keeps the list and adds the line to it', () => {
  const p = escalate(card(['first', 'second']));
  assert.equal(p.ok, true, p.reason);
  assert.ok(Array.isArray(p.patch.notes), JSON.stringify(p.patch.notes));
  assert.deepEqual(p.patch.notes.slice(0, 2), ['first', 'second']);
  assert.match(p.patch.notes.slice(2).join('\n'), /a strong model is not enough/);
});

test('escalating a card with other non-text notes does not overwrite them', () => {
  const p = escalate(card({ by: 'someone' }));
  assert.equal(p.ok, true, p.reason);
  assert.ok(!('notes' in p.patch) || JSON.stringify(p.patch.notes) === JSON.stringify({ by: 'someone' }), JSON.stringify(p.patch.notes));
  assert.ok(p.patch.escalation, 'the escalation itself is still recorded');
});

// Card lorpes: one notes policy for notesAppend, escalate and the park release. Text and no notes: join as text. A list keeps
// its content and the note joins it, whichever path writes it. Any other shape is never overwritten: a notesAppend is refused
// with the reason (the worker asked for a write that cannot land), while escalate and the release skip the note and still act.
const append = (c) => planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, tasks: [c], now: NOW, body: { id: 'c1', notesAppend: 'a new note' } });

test('notesAppend on list notes appends to the list, like escalate does', () => {
  const p = append(card(['first', 'second']));
  assert.equal(p.ok, true, p.reason);
  assert.ok(Array.isArray(p.patch.notes), JSON.stringify(p.patch.notes));
  assert.deepEqual(p.patch.notes, ['first', 'second', 'a new note']);
});

test('notesAppend on other non-text notes is refused with the reason and nothing is written', () => {
  const p = append(card({ by: 'someone' }));
  assert.equal(p.ok, false);
  assert.match(p.reason, /notes are not text/);
});

test('notesAppend on text or no notes behaves as before', () => {
  assert.equal(append(card('earlier note')).patch.notes, 'earlier note\na new note');
  assert.equal(append(card()).patch.notes, 'a new note');
});
