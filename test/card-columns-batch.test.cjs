'use strict';

// cardColumnsOf reads the board once for a whole pass and gives the same columns as cardColumn per card.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { cardColumn, cardColumnsOf } = loadTs('src/shared/waitingOn.ts');
const { floorStatus, floorStatusOf } = loadTs('src/shared/deskNotes.ts');

const board = [
  { id: 'a', status: 'done' },
  { id: 'b', status: 'doing' },
  { id: 'c', status: 'doing', dependsOn: ['a'] },
  { id: 'd', status: 'doing', dependsOn: ['b'] },
  { id: 'e', status: 'todo', dependsOn: ['missing'] },
  { id: 'f', status: 'doing', workerWait: { kind: 'card', id: 'b' } },
  { id: 'g', status: 'doing', workerWait: { kind: 'card', id: 'a' } },
  { id: 'h', status: 'blocked' },
  { id: 'i', status: 'doing', backloggedAt: '2026-12-01T00:00:00Z' },
  { id: 'dup', status: 'done' },
  { id: 'dup', status: 'todo' },
  { id: 'j', status: 'doing', dependsOn: ['dup'] },
  null,
  'junk',
];

test('cardColumnsOf matches cardColumn for every card', () => {
  const columnOf = cardColumnsOf(board);
  for (const t of board) assert.equal(columnOf(t), cardColumn(t, board), JSON.stringify(t));
});

test('floorStatusOf matches floorStatus for every card', () => {
  const statusOf = floorStatusOf(board);
  for (const t of board.filter((x) => x && typeof x === 'object')) assert.equal(statusOf(t), floorStatus(t, board), t.id);
});

test('a pass over the board with cardColumnsOf walks the board once, not once per card', () => {
  let walks = 0;
  const counted = new Proxy(board, {
    get(target, key, recv) {
      if (key === Symbol.iterator || key === 'filter' || key === 'some' || key === 'find') walks++;
      return Reflect.get(target, key, recv);
    },
  });
  const columnOf = cardColumnsOf(counted);
  for (const t of board) columnOf(t);
  assert.equal(walks, 1);
  const statusOf = floorStatusOf(counted);
  for (const t of board.filter((x) => x && typeof x === 'object')) statusOf(t);
  assert.equal(walks, 2);
});
