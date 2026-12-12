'use strict';

// A pin must not reach an engine a reservation keeps from the card's kind. Live
// 2026-11-26: roster.json held a persisted codex/gpt-6.2-sol pin for Bulbasaur and
// Charmander, and every code card they started picked "pinned to codex/gpt-6.2-sol"
// while codex was reserved for splat, visual-judgment and image-making.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');

const NOW = Date.parse('2026-11-26T19:19:00Z');
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const RES = [{ provider: 'codex', kinds: ['splat', 'visual-judgment', 'image-making'], until: '2027-01-01T00:00:00Z' }];
const TIERS = { top: [], strong: [OPUS, SOL], medium: [], light: [] };
const cand = (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` });

function switcher(stored) {
  return createModelSwitcher({
    now: () => NOW,
    agent: (id) => ({ id, name: id, isGod: false, current: OPUS, walk: [OPUS, SOL], live: true }),
    quiet: () => true,
    closing: () => false,
    choices: () => [OPUS, SOL],
    persistPin: () => {},
    persistEngine: () => {},
    restart: async () => true,
    ledger: () => {},
    storedPin: () => stored
  });
}

const walkFor = (kind, tiers = TIERS) => resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: NOW, reservations: RES, kind });
const pickWith = (walk, pin) => pickAgentEntry({ walk, candidateOf: cand, readings: {}, nowMs: NOW, pin: pin?.entry ?? null, pinSource: pin?.source });

test('a stored pin reports where it came from', async () => {
  assert.deepEqual(switcher(SOL).pinned('w', () => true), { entry: SOL, source: 'stored' });
  const sw = switcher(null);
  await sw.switchAgentModel('w', SOL, 'phone');
  assert.deepEqual(sw.pinned('w', () => true), { entry: SOL, source: 'session' });
  await sw.freshRestart('w', 'checkpoint');
  assert.deepEqual(sw.pinned('w', () => true), { entry: OPUS, source: 'fresh-restart' });
});

test('a codex pin on a code card while codex is reserved does not get codex', () => {
  const p = pickWith(walkFor('code'), switcher(SOL).pinned('w', () => true));
  assert.deepEqual(p.entry, OPUS);
  assert.notEqual(p.pinned, true);
  assert.equal(p.pinSource, 'stored');
  assert.match(p.reason, /pin codex\/gpt-6\.2-sol \(stored\) ignored: codex reserved until 2027-01-01 for splat/);
});

test('a reserved pin with nothing else on the walk waits instead of taking the reserved engine', () => {
  const p = pickWith(walkFor('code', { top: [], strong: [SOL], medium: [], light: [] }), { entry: SOL, source: 'session' });
  assert.equal(p.entry, null);
  assert.equal(p.quotaBlocked, true);
});

test('a card without a kind is not one the reservation is for, so the pin is refused too', () => {
  const p = pickWith(walkFor(undefined), { entry: SOL, source: 'stored' });
  assert.deepEqual(p.entry, OPUS);
});

test('the same pin holds on a card of a reserved kind', () => {
  const p = pickWith(walkFor('splat'), { entry: SOL, source: 'stored' });
  assert.deepEqual(p.entry, SOL);
  assert.equal(p.pinned, true);
  assert.equal(p.pinSource, 'stored');
  assert.match(p.reason, /pinned to codex\/gpt-6\.2-sol \(stored\)/);
});
