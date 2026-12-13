'use strict';

// An image-making step never falls through to Claude: when its reserved engine is full the
// pick waits (quotaBlocked) with a reset time. A code step on the same agent still falls back.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { resolveAgentWalk, kindMayUseClaude } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');

const NOW = Date.parse('2026-12-10T01:38:00Z');
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const TIERS = { top: [FABLE, ASTRA], strong: [OPUS], medium: [SONNET], light: [] };
const RES = [{ provider: 'codex', kinds: ['image-making'], until: '2026-12-30T00:00:00Z' }];
const RESET = NOW + 90 * 60_000;
const READINGS = { codex: { percent: 100, roomAtMs: RESET }, claude: { percent: 10 } };
const cand = (e) => ({ engine: e.provider, label: e.provider + '/' + e.model });

const walkFor = (kind, difficulty) => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty, nowMs: NOW, reservations: RES, kind });

test('kindMayUseClaude is false only for image-making', () => {
  assert.equal(kindMayUseClaude('image-making'), false);
  for (const k of ['code', 'splat', 'visual-judgment', 'video', undefined]) assert.equal(kindMayUseClaude(k), true);
});

test('image-making walk holds no Claude entry', () => {
  for (const d of [undefined, 'normal', 'hard']) {
    const w = walkFor('image-making', d);
    assert.ok(w.walk.length > 0);
    assert.ok(w.walk.every((x) => x.entry.provider !== 'claude'), String(d));
  }
});

test('codex full on an image-making step: the pick waits, naming the reset', () => {
  for (const d of [undefined, 'hard']) {
    const pick = pickAgentEntry({ walk: walkFor('image-making', d), candidateOf: cand, readings: READINGS, nowMs: NOW });
    assert.equal(pick.quotaBlocked, true, String(d));
    assert.equal(pick.entry, null);
    assert.match(pick.reason, /next room in/);
  }
});

test('codex with room on an image-making step still picks codex', () => {
  const pick = pickAgentEntry({ walk: walkFor('image-making'), candidateOf: cand, readings: { codex: { percent: 5 }, claude: { percent: 5 } }, nowMs: NOW });
  assert.equal(pick.entry.model, 'gpt-6.2-astra');
});

function rig(kind) {
  const card = { id: 'c1', title: 't', kind, steps: [{ title: 's', kind }] };
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => card,
    walk: (_id, step) => resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: NOW, reservations: RES, kind: step?.kind }),
    pin: () => null,
    usable: () => true,
    readings: () => READINGS,
    candidateOf: (_id, e) => cand(e),
    ledger: () => {},
    reportPin: () => {},
    fallback: () => [SONNET, OPUS, FABLE]
  });
  const out = p.choose({ agentId: 'w', isGod: false, current: ASTRA });
  return out;
}

test('picker: image-making with codex full waits instead of the Claude fallback', () => {
  const r = rig('image-making');
  assert.equal(r.quotaBlocked, true);
  assert.equal(r.entry, null);
});

test('picker: a code step on the same rig still falls back to Claude', () => {
  const r = rig('code');
  assert.equal(r.quotaBlocked, false);
  assert.equal(r.entry.provider, 'claude');
});

test('a reserved kind other than image-making stays on its reserved engines and never falls to Claude', () => {
  const res = [{ provider: 'codex', kinds: ['splat'], until: '2026-12-30T00:00:00Z' }];
  const w = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: NOW, reservations: res, kind: 'splat' });
  assert.equal(w.reservedOnly, true);
  assert.deepEqual(w.walk.map((x) => x.entry.provider), ['codex']);
  const code = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: NOW, reservations: res, kind: 'code' });
  assert.ok(!code.reservedOnly);
});

test('image-making never takes a non-reserved non-Claude engine', () => {
  const tiers = { ...TIERS, top: [FABLE, ASTRA, { provider: 'antigravity', model: 'agy-x' }] };
  const w = resolveAgentWalk({ tiers, agentTier: 'strong', nowMs: NOW, reservations: RES, kind: 'image-making' });
  assert.deepEqual(w.walk.map((x) => x.entry.provider), ['codex']);
});
