'use strict';

// Card task-20261212215019-5762. 12-12 11:19-16:32 CST: 26 "agy did not answer: no model output in its first 5 min"
// restarts. The per-worker hold (card 2410) lasted 30 min and lived in memory, so it ended with the clock or with a
// Camp restart (44 app-start rows that day), and the picker sent the worker straight back to agy (tepig 11:27, a
// restart at 11:28, tepig again 11:35). An engine that failed a no-output start stays out of every worker's walk
// until a session on it answers; after a cooldown one worker is let through as the trial, and a failed trial
// doubles the cooldown.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { engineFor } = loadTs('src/main/engineChoice.ts');
const { entryLabel } = loadTs('src/shared/modelEntry.ts');
const outage = () => loadTs('src/main/engineOutage.ts');

const MIN = 60_000;
const T0 = Date.parse('2026-12-12T17:27:34.000Z'); // 11:27 CST, tepig's first silent agy start
const memoryStore = () => { let saved = null; return { load: () => saved, save: (s) => { saved = JSON.parse(JSON.stringify(s)); } }; };
const make = (store = memoryStore()) => { const { EngineOutages } = outage(); return { o: new EngineOutages({ log: () => {}, persist: store }), store }; };

test('a failed no-output start holds the engine for every worker, not only the one that failed', () => {
  const { o } = make();
  o.workerFailed('tepig', 'agy', 'no model output', T0);
  assert.equal(o.blocks('tepig', 'agy', T0 + MIN), true);
  assert.equal(o.blocks('grookey', 'agy', T0 + MIN), true);
  assert.equal(o.blocks('grookey', 'agy-claude', T0 + MIN), true, 'one CLI runs both agy engines');
  assert.equal(o.blocks('grookey', 'claude', T0 + MIN), false);
});

test('the hold does not lapse on the clock alone: past the cooldown only one worker is let through as the trial', () => {
  const { o } = make();
  const { ENGINE_FAILURE_HOLD_MS } = outage();
  o.workerFailed('tepig', 'agy', 'no model output', T0);
  const later = T0 + ENGINE_FAILURE_HOLD_MS + MIN;
  assert.equal(o.blocks('quaxly', 'agy', later), false, 'a query alone takes no trial');
  assert.equal(o.blocks('grookey', 'agy', later), false, 'a query alone takes no trial');
  o.trialStarted('grookey', 'agy', later);
  assert.equal(o.blocks('bulbasaur', 'agy', later), true, 'every other worker stays off agy while the trial runs');
  assert.equal(o.blocks('tepig', 'agy', later), true);
  assert.equal(o.blocks('grookey', 'agy', later + MIN), false, 'the trial worker keeps its place');
});

test('a failed trial doubles the cooldown; an answer closes the breaker for everyone', () => {
  const { o } = make();
  const { ENGINE_FAILURE_HOLD_MS } = outage();
  o.workerFailed('tepig', 'agy', 'no model output', T0);
  const t1 = T0 + ENGINE_FAILURE_HOLD_MS + MIN;
  assert.equal(o.blocks('grookey', 'agy', t1), false);
  o.trialStarted('grookey', 'agy', t1);
  o.workerFailed('grookey', 'agy', 'no model output', t1 + 5 * MIN);
  assert.equal(o.blocks('bulbasaur', 'agy', t1 + 5 * MIN + ENGINE_FAILURE_HOLD_MS + MIN), true, 'second cooldown is longer than the first');
  assert.equal(o.blocks('bulbasaur', 'agy', t1 + 5 * MIN + 2 * ENGINE_FAILURE_HOLD_MS + MIN), false, 'and ends after twice the first');
  o.answered('agy', t1 + 5 * MIN + 2 * ENGINE_FAILURE_HOLD_MS + 2 * MIN);
  for (const w of ['tepig', 'grookey', 'bulbasaur']) assert.equal(o.blocks(w, 'agy', t1 + 5 * MIN + 2 * ENGINE_FAILURE_HOLD_MS + 3 * MIN), false);
});

test('a silent codex start stays a per-worker hold: the breaker is agy-only', () => {
  const { o } = make();
  o.workerFailed('tepig', 'codex', 'no model output', T0);
  assert.equal(o.blocks('grookey', 'codex', T0 + MIN), false);
});

test('the cooldown has a ceiling', () => {
  const { o } = make();
  const { ENGINE_FAILURE_HOLD_MAX_MS } = outage();
  let now = T0;
  for (let i = 0; i < 12; i++) { o.workerFailed('tepig', 'agy', 'no model output', now); now += 1; }
  assert.equal(o.blocks('grookey', 'agy', now + ENGINE_FAILURE_HOLD_MAX_MS + MIN), false);
});

test('the hold survives a Camp restart', () => {
  const store = memoryStore();
  const first = make(store).o;
  first.workerFailed('tepig', 'agy', 'no model output', T0);
  const { o: restarted } = make(store);
  assert.equal(restarted.blocks('tepig', 'agy', T0 + 8 * MIN), true, 'tepig 11:35 would have been re-picked onto agy');
  assert.equal(restarted.blocks('grookey', 'agy', T0 + 8 * MIN), true);
});

test('an answer is remembered across a restart too', () => {
  const store = memoryStore();
  const first = make(store).o;
  first.workerFailed('tepig', 'agy', 'no model output', T0);
  first.answered('agy', T0 + MIN);
  assert.equal(make(store).o.blocks('tepig', 'agy', T0 + 2 * MIN), false);
});

test('picker: after tepig fails a no-output agy start, the next pick for tepig and for others lands off agy', () => {
  const { o } = make();
  let now = T0;
  const tiers = { top: [], strong: [], medium: [
    { provider: 'antigravity', model: 'gemini-4-hydrogen-medium' },
    { provider: 'claude', model: 'claude-sonnet-5-6' }
  ], light: [] };
  const held = (id, e) => o.blocks(id, engineFor(e.provider, e.model), now);
  const picker = createAgentPicker({
    now: () => now,
    nextCard: () => ({ id: 'task-x', title: 'code', kind: 'code', status: 'todo' }),
    walk: () => resolveAgentWalk({ tiers, agentTier: 'medium', difficulty: 'normal', nowMs: now }),
    pin: () => null,
    usable: (id, e) => !held(id, e),
    readings: () => ({ agy: { percent: 10 }, 'agy-claude': { percent: 10 }, claude: { percent: 10 } }),
    candidateOf: (id, e) => ({ engine: engineFor(e.provider, e.model), label: entryLabel(e), blocked: held(id, e) }),
    ledger: () => {},
    log: () => {},
    reportPin: () => {}
  });
  const choose = (agentId) => { const r = picker.choose({ agentId, isGod: false }); return r.entry ? entryLabel(r.entry) : null; };
  assert.equal(choose('tepig'), 'antigravity/gemini-4-hydrogen-medium');
  picker.forget('tepig');
  o.workerFailed('tepig', 'agy', 'no model output', now);
  now += 8 * MIN;
  assert.equal(choose('tepig'), 'claude/claude-sonnet-5-6');
  assert.equal(choose('grookey'), 'claude/claude-sonnet-5-6');
});

test('workers failing together share one cooldown; it does not escalate per worker', () => {
  const { o } = make();
  const { ENGINE_FAILURE_HOLD_MS } = outage();
  for (const [i, w] of ['a', 'b', 'c', 'd'].entries()) o.workerFailed(w, 'agy', 'no model output', T0 + i);
  assert.equal(o.blocks('e', 'agy', T0 + ENGINE_FAILURE_HOLD_MS + MIN), false);
});

test('an ineligible worker (quota-blocked or no pending work) does not claim the trial slot', () => {
  const { o } = make();
  const { ENGINE_FAILURE_HOLD_MS } = outage();
  o.workerFailed('tepig', 'agy', 'no model output', T0);
  const later = T0 + ENGINE_FAILURE_HOLD_MS + MIN;
  o.trialStarted('idle', 'agy', later, () => false);
  assert.equal(o.blocks('grookey', 'agy', later), false, 'the slot stays open');
  o.trialStarted('grookey', 'agy', later, () => true);
  assert.equal(o.blocks('bulbasaur', 'agy', later), true, 'an eligible worker takes it');
});
