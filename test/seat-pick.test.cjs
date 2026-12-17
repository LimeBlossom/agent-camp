'use strict';

// Seat choice for the office floor: god takes seat 0, Pichu takes the theme's
// desk-pichu seat when it has one, nobody else is handed that seat.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { pickSeat } = loadTs('src/shared/seatPick.ts');

// The pokemon theme is a runtime pack outside this repo. Point
// POKE_CAMP_THEME_MAP at its maps/pokemon.tmj to check the desk is defined.
test('pokemon theme map defines the desk-pichu spawn (when the pack is available)', { skip: !process.env.POKE_CAMP_THEME_MAP }, () => {
  const map = require('node:fs').readFileSync(process.env.POKE_CAMP_THEME_MAP, 'utf8');
  assert.ok(map.includes('"desk-pichu"'), 'desk-pichu spawn missing from the theme map');
});

test('god agent takes seat 0', () => {
  assert.equal(pickSeat({ isGod: true, id: 'michael' }, { count: 4, claimed: new Set(), pichuSeat: -1 }), 0);
});

test('pichu takes its own seat, not the first free pc seat', () => {
  assert.equal(pickSeat({ id: 'pichu' }, { count: 5, claimed: new Set([0]), pichuSeat: 4 }), 4);
});

test('other agents skip the pichu seat', () => {
  const claimed = new Set([0, 1, 2, 3]);
  assert.equal(pickSeat({ id: 'ash' }, { count: 5, claimed, pichuSeat: 4 }), null);
});

test('pichu falls back to the first free seat when the theme has no desk-pichu', () => {
  assert.equal(pickSeat({ id: 'pichu' }, { count: 4, claimed: new Set([0, 1]), pichuSeat: -1 }), 2);
});
