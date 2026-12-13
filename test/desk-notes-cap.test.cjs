'use strict';

// A desk shows only the cards the Tasks tab counts as Doing, capped, with an overflow pile.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { DESK_NOTE_CAP, floorStatus, deskNoteSlots } = loadTs('src/shared/deskNotes.ts');

test('a desk with more live cards than the cap draws cap notes plus the pile', () => {
  const s = deskNoteSlots(DESK_NOTE_CAP + 40);
  assert.equal(s.notes.length, DESK_NOTE_CAP);
  assert.equal(s.pile, true);
});

test('a desk at or under the cap draws every note and no pile', () => {
  for (const n of [0, 1, DESK_NOTE_CAP]) {
    const s = deskNoteSlots(n);
    assert.equal(s.notes.length, n);
    assert.equal(s.pile, false);
  }
});

test('a doing card waiting on a card draws no desk note; a clear one does', () => {
  const dep = { id: 'a', status: 'todo' };
  const waiting = { id: 'b', status: 'doing', dependsOn: ['a'] };
  const live = { id: 'c', status: 'doing' };
  const all = [dep, waiting, live];
  assert.equal(floorStatus(waiting, all), 'blocked');
  assert.equal(floorStatus(live, all), 'doing');
  assert.equal(floorStatus(dep, all), 'todo');
});

test('a raw-doing card parked on a worker draws on the blocked cork, never nowhere', () => {
  const target = { id: 'w', status: 'todo' };
  const parked = { id: 'p', status: 'doing', workerWait: { kind: 'card', id: 'w' } };
  assert.equal(floorStatus(parked, [parked, target]), 'blocked');
});

test('OfficeFloor draws desk notes through the capped helper and the derived status', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'src/renderer/src/scene/office/OfficeFloor.tsx'), 'utf8');
  assert.match(src, /deskNoteSlots\(/);
  assert.match(src, /floorStatusOf\(arr\)/);
  assert.doesNotMatch(src, /idx \* 7/);
});
