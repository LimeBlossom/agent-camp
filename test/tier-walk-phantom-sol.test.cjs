'use strict';
// camp-tier-walk-phantom-sol-step: no Sol step when exclusions or reservations remove Sol; an
// empty worker walk whose current engine is itself excluded is flagged in the ledger.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { resolveAgentWalk, walkStepLabel } = loadTs('src/shared/modelTiers.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');

const NOW = Date.parse('2026-12-04T12:00:00Z');
const E = (provider, model) => ({ provider, model });
const OPUS = E('claude', 'claude-opus-5-5'), SONNET = E('claude', 'claude-sonnet-5-5'), HAIKU = E('claude', 'claude-haiku-5-5');
const SOL = E('codex', 'gpt-6.2-sol');
const TIERS = { top: [], strong: [OPUS, SOL], medium: [SONNET], light: [HAIKU] };
const labels = (w) => w.tiers.map((_, i) => walkStepLabel(w, i));

test('baseline: Sol configured and runnable gives the Sol step', () => {
  const w = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: NOW });
  assert.deepEqual(w.tiers, ['medium', 'strong', 'light', 'strong']);
  assert.equal(w.solAt, 1);
});

test('Sol excluded for the agent: no phantom Sol step, no mediumFallback', () => {
  const w = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: NOW, exclusion: (e) => (e.provider === 'codex' ? 'no codex here' : null) });
  assert.deepEqual(w.tiers, ['medium', 'light', 'strong']);
  assert.equal(w.solAt, undefined);
  assert.equal(w.mediumFallback, undefined);
  assert.deepEqual(labels(w), ['Medium', 'Light', 'Strong']);
  assert.deepEqual(w.walk.map((x) => x.entry.model), ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5']);
});

test('Sol reserved away from the card kind: no phantom Sol step', () => {
  const reservations = [{ provider: 'codex', model: 'gpt-6.2-sol', kinds: ['image-making'], until: '2027-01-01T00:00:00Z' }];
  const w = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', kind: 'code', nowMs: NOW, reservations });
  assert.deepEqual(w.tiers, ['medium', 'light', 'strong']);
  assert.equal(w.solAt, undefined);
  assert.equal(w.mediumFallback, undefined);
  assert.equal(w.walk.some((x) => x.entry.model === 'gpt-6.2-sol'), false);
  assert.deepEqual(labels(w), ['Medium', 'Light', 'Strong']);
});

function picker({ current, exclusion }) {
  const ledger = [];
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => ({ id: 'c', difficulty: 'normal' }),
    walk: () => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW, exclusion }),
    pin: () => null, usable: () => true, readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: e.model, label: `${e.provider}/${e.model}` }),
    ledger: (row) => ledger.push(row), reportPin: () => {}
  });
  return { result: p.choose({ agentId: 'w', isGod: false, current }), ledger };
}

test('empty worker walk with its current engine excluded is flagged loudly in the ledger', () => {
  const { result, ledger } = picker({ current: E('antigravity', 'gemini-x'), exclusion: () => 'sandboxed: no agy' });
  assert.equal(result.entry, null);
  const flag = ledger.find((r) => r.kind === 'agent-pick-error');
  assert.ok(flag, 'expected an agent-pick-error ledger row');
  assert.equal(flag.agentId, 'w');
  assert.match(flag.error, /every engine on the walk is ruled out/);
  assert.match(flag.error, /current engine antigravity\/gemini-x/);
});

test('empty walk, current engine is among the excluded: flagged as ruled out too', () => {
  const { ledger } = picker({ current: SONNET, exclusion: () => 'no' });
  const flag = ledger.find((r) => r.kind === 'agent-pick-error');
  assert.ok(flag);
  assert.match(flag.error, /current engine claude\/claude-sonnet-5-5 is ruled out too/);
});

test('empty walk, current engine absent from excluded: flagged without the ruled-out-too clause', () => {
  const { ledger } = picker({ current: E('claude', 'claude-unlisted'), exclusion: () => 'no' });
  const flag = ledger.find((r) => r.kind === 'agent-pick-error');
  assert.ok(flag);
  assert.match(flag.error, /keeping current engine claude\/claude-unlisted/);
  assert.doesNotMatch(flag.error, /ruled out too/);
});

test('excluded Sol is recorded once in walk.excluded', () => {
  const w = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW, exclusion: (e) => (e.provider === 'codex' ? 'no codex here' : null) });
  assert.equal(w.excluded.filter((x) => x.entry.model === 'gpt-6.2-sol').length, 1);
  assert.equal(w.excluded.length, 1);
});

function mk(walkFn, ledger) {
  return createAgentPicker({
    now: () => NOW, nextCard: () => ({ id: 'c', difficulty: 'normal' }), walk: walkFn,
    pin: () => null, usable: () => true, readings: () => ({}),
    candidateOf: (_id, e) => ({ engine: e.model, label: `${e.provider}/${e.model}` }),
    ledger: (row) => ledger.push(row), reportPin: () => {}
  });
}

test('reservations emptying the walk write no ruled-out error', () => {
  const ledger = [];
  const reservations = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6.2-sol'].map((model) => ({ provider: model.startsWith('gpt') ? 'codex' : 'claude', model, kinds: ['image-making'], until: '2027-01-01T00:00:00Z' }));
  const p = mk(() => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', kind: 'code', difficulty: 'normal', nowMs: NOW, reservations }), ledger);
  p.choose({ agentId: 'w', isGod: false, current: SONNET });
  assert.equal(ledger.some((r) => r.kind === 'agent-pick-error'), false);
});

test('two choose() calls give one error row', () => {
  const ledger = [];
  const p = mk(() => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW, exclusion: () => 'no' }), ledger);
  p.choose({ agentId: 'w', isGod: false, current: SONNET });
  p.choose({ agentId: 'w', isGod: false, current: SONNET });
  assert.equal(ledger.filter((r) => r.kind === 'agent-pick-error').length, 1);
});

test('a normal pick writes no error row', () => {
  const { ledger } = picker({ current: SONNET, exclusion: () => null });
  assert.equal(ledger.some((r) => r.kind === 'agent-pick-error'), false);
});

test('a successful pick clears the empty-walk dedup, so the next empty walk is reported again', () => {
  const ledger = [];
  let exclusion = () => 'no';
  const p = mk(() => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW, exclusion }), ledger);
  p.choose({ agentId: 'w', isGod: false, current: SONNET });
  exclusion = () => null;
  const ok = p.choose({ agentId: 'w', isGod: false, current: SONNET });
  assert.ok(ok.entry, 'the walk with no exclusions picks an engine');
  exclusion = () => 'no';
  p.choose({ agentId: 'w', isGod: false, current: SONNET });
  assert.equal(ledger.filter((r) => r.kind === 'agent-pick-error').length, 2);
});

test('an empty walk with a different exclusion set is reported again, not deduped away', () => {
  const ledger = [];
  let reason = 'sandboxed';
  const p = mk(() => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW, exclusion: () => reason }), ledger);
  p.choose({ agentId: 'w', isGod: false, current: SONNET });
  reason = 'quota policy';
  p.choose({ agentId: 'w', isGod: false, current: SONNET });
  const errors = ledger.filter((r) => r.kind === 'agent-pick-error');
  assert.equal(errors.length, 2);
  assert.match(errors[1].error, /quota policy/);
});
