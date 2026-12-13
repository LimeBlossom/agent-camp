'use strict';

// A pin to an engine a reservation keeps from the current step's kind is refused when it
// is set, with the reason, instead of being stored and then ignored at every fresh start.
// Pins already stored are Lime's: the picker reports them (step-engine-pick.test.cjs)
// and nothing removes them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const steps = () => loadTs('src/shared/cardSteps.ts');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');

const NOW = Date.parse('2026-11-28T04:00:00Z');
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const RES = [{ provider: 'codex', kinds: ['splat', 'visual-judgment', 'image-making'], until: '2027-01-01T00:00:00Z', note: 'Astra splat work' }];
const TESTS = { number: 1, total: 2, title: 'tests', kind: 'code', tests: true };
const ART = { number: 2, total: 2, title: 'splat', kind: 'splat', tests: false };
const refusal = (entry, step, over = {}) => steps().reservedPinError({ entry, agent: 'Charmander', cardId: 'wwr-px-bull-wrathbull', step, reservations: RES, nowMs: NOW, ...over });

test('a codex pin on a code step is refused, naming the reservation, the card and the step', () => {
  const err = refusal(SOL, TESTS);
  assert.match(err, /codex\/gpt-6\.2-sol/);
  assert.match(err, /reserved until 2027-01-01 for splat, visual-judgment, image-making/);
  assert.match(err, /wwr-px-bull-wrathbull/);
  assert.match(err, /step 1\/2 tests \(code\)/);
});

test('the same pin is allowed while a step of a reserved kind is current; a claude pin never trips it', () => {
  assert.equal(refusal(SOL, ART), undefined);
  assert.equal(refusal(OPUS, TESTS), undefined);
  assert.equal(refusal(SOL, TESTS, { nowMs: Date.parse('2027-01-02T00:00:00Z') }), undefined, 'an expired reservation refuses nothing');
});

test('with no open card no step is reserved work, so the pin is refused and says so', () => {
  const err = refusal(SOL, null, { cardId: undefined });
  assert.match(err, /no open card/);
  assert.match(err, /reserved until 2027-01-01/);
});

function switcher(pinRefusal) {
  const s = { persisted: [], ledger: [], restarts: [] };
  const sw = createModelSwitcher({
    now: () => NOW,
    agent: (id) => ({ id, name: id, isGod: false, current: OPUS, walk: [OPUS, SOL], live: false }),
    quiet: () => true,
    closing: () => false,
    choices: () => [OPUS, SOL],
    persistPin: (id, e) => s.persisted.push(e),
    persistEngine: () => {},
    restart: async (id) => { s.restarts.push(id); return true; },
    ledger: (ev) => s.ledger.push(ev),
    storedPin: () => null,
    pinRefusal
  });
  return { s, sw };
}

test('a switch onto a refused pin stores nothing and returns the reason', async () => {
  const why = 'codex/gpt-6.2-sol is reserved until 2027-01-01 for splat; current step 1/2 tests (code)';
  const { s, sw } = switcher((_id, e) => (e.provider === 'codex' ? why : null));
  const r = await sw.switchAgentModel('w', SOL, 'phone');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'reserved');
  assert.equal(r.error, why);
  assert.deepEqual(s.persisted, []);
  assert.equal(sw.pinned('w', () => true), null);
  const ok = await sw.switchAgentModel('w', OPUS, 'phone');
  assert.equal(ok.ok, true);
});

test('main checks every pin against the current step', () => {
  const src = indexSource();
  const at = src.indexOf('createModelSwitcher({');
  assert.ok(at >= 0);
  const deps = src.slice(at, src.indexOf('\n});', at));
  assert.ok(/pinRefusal:/.test(deps), 'createModelSwitcher gets a pinRefusal dep');
  assert.ok(/reservedPinError\(/.test(src), 'index.ts refuses pins through reservedPinError');
});
