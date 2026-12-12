'use strict';

// A fresh pick never waits on a limit while Claude has headroom: when every walked
// entry is full, held or refused, it falls back to a Claude entry from any tier.
// A refused entry is skipped without a reading; a limit-switch target survives a null pick.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createAgentPicker, claudeFallback } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const NOW = Date.parse('2026-11-30T18:00:00Z');
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const FLASH = { provider: 'antigravity', model: 'gemini-3.8-flash-medium' };
const HYDRO = { provider: 'antigravity', model: 'gemini-4-hydrogen-medium' };
const ENGINE = { claude: 'claude', antigravity: 'agy', codex: 'codex' };
const card = { id: 'c1', title: 'c1', kind: 'code', status: 'todo', assignee: 'boss', difficulty: 'normal' };
const reading = (percent) => ({ percent, rankPercent: percent, rankWindow: '7d', window: '7d' });
const TIERS = { top: [], strong: [OPUS], medium: [SONNET], light: [FLASH, LUNA, HYDRO] };

function rig({ readings = {}, blocked = [], unusable = [], limitTarget = null, fallback, tiers = TIERS, agentTier = 'light', isGod = true, current = FLASH } = {}) {
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => card,
    walk: (_id, step) => resolveAgentWalk({ tiers, agentTier, nowMs: NOW, kind: step?.kind }),
    pin: () => null,
    usable: (_id, e) => !unusable.includes(e.model),
    readings: () => readings,
    candidateOf: (_id, e) => ({ engine: ENGINE[e.provider], label: `${e.provider}/${e.model}`, blocked: blocked.includes(e.model) }),
    ledger: () => {},
    reportPin: () => {},
    thresholds: () => ({ fullPercent: 99 }),
    limitTarget: () => limitTarget,
    fallback: fallback === undefined ? () => claudeFallback(tiers) : fallback
  });
  return () => p.choose({ agentId: 'boss', isGod, current });
}

test('every non-Claude entry full or held: the pick falls back to Claude with headroom', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(91) }, blocked: [FLASH.model], agentTier: 'light' })();
  assert.equal(r.quotaBlocked, false);
  assert.equal(r.entry.provider, 'claude');
});

test('the fallback tries the cheapest Claude tier first', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(10) } })();
  assert.equal(r.entry.model, SONNET.model);
});

test('Claude full too: the pick still waits', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(100) } })();
  assert.equal(r.quotaBlocked, true);
  assert.equal(r.entry, null);
});

test('a Claude entry that is not usable is not a fallback', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(10) }, unusable: [SONNET.model, OPUS.model] })();
  assert.equal(r.quotaBlocked, true);
});

test('claudeFallback lists Claude entries light to top, skipping others and duplicates', () => {
  const t = { top: [{ provider: 'claude', model: 'claude-fable-5-2' }], strong: [OPUS, LUNA], medium: [SONNET], light: [FLASH, SONNET] };
  assert.deepEqual(claudeFallback(t).map((e) => e.model), ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2']);
});

test('an unusable entry with no reading is skipped, not picked again', () => {
  const r = rig({ tiers: { top: [], strong: [], medium: [], light: [HYDRO, LUNA] }, readings: {}, unusable: [HYDRO.model] })();
  assert.equal(r.entry.model, LUNA.model);
});

test('a limit-switch target stands when the follow-up pick comes back null', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(100) }, limitTarget: OPUS, fallback: () => [] })();
  assert.equal(r.quotaBlocked, false);
  assert.equal(r.entry.model, OPUS.model);
});

test('a limit-switch target that is no longer usable does not override the wait', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(100) }, limitTarget: OPUS, unusable: [OPUS.model], fallback: () => [] })();
  assert.equal(r.quotaBlocked, true);
});

test('agy and codex full, Claude at 91%: the Boss goes to Claude, not local', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(91) }, blocked: [FLASH.model], agentTier: 'light' })();
  assert.equal(r.quotaBlocked, false);
  assert.equal(r.entry.provider, 'claude');
  assert.equal(r.entry.model, SONNET.model);
});

test('all hosted providers full: the Boss waits instead of falling back to local', () => {
  const r = rig({ readings: { agy: reading(100), codex: reading(100), claude: reading(100) }, blocked: [FLASH.model], agentTier: 'light' })();
  assert.equal(r.quotaBlocked, true);
  assert.equal(r.entry, null);
});
