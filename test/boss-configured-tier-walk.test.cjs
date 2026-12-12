'use strict';

// A Boss fresh start always begins at the configured godTier. Its current model may
// have come from the local last resort or a prior light-tier pick.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const LOCAL = { provider: 'claude', model: 'triage-local' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const FLASH = { provider: 'antigravity', model: 'gemini-3.8-flash-high' };
const TIERS = { top: [], strong: [SOL], medium: [SONNET], light: [FLASH, LUNA] };
const NOW = Date.parse('2026-11-30T19:23:19Z');
const reading = (percent) => ({ percent, rankPercent: percent, rankWindow: '7d', window: '7d' });

function chooseFrom(current) {
  const picker = createAgentPicker({
    now: () => NOW,
    nextCard: () => ({ id: 'boss-card', title: 'Boss card', kind: 'code', status: 'todo' }),
    walk: (_id, step, _card, req) => resolveAgentWalk({
      tiers: TIERS,
      // Mirrors the main picker dependency: Boss is expected to use configured godTier.
      agentTier: req.isGod ? 'strong' : 'light', isGod: !!req.isGod,
      nowMs: NOW,
      kind: step?.kind
    }),
    pin: () => null,
    usable: () => true,
    readings: () => ({ claude: reading(100), agy: reading(100), codex: reading(0) }),
    candidateOf: (_id, entry) => ({
      engine: entry.provider === 'codex' ? 'codex' : entry.provider === 'antigravity' ? 'agy' : 'claude',
      label: `${entry.provider}/${entry.model}`
    }),
    fallback: () => [],
    ledger: () => {},
    reportPin: () => {}
  });
  return picker.choose({ agentId: 'god', isGod: true, current });
}

test('Boss fresh-start picker wiring uses cfg.godTier instead of inferring from req.current', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
  const block = source.match(/const agentPicker = createAgentPicker\(\{([\s\S]*?)\n\}\);/);
  assert.ok(block, 'main wires the agent picker');
  assert.match(block[1], /req\.isGod\s*\?\s*\(isTier\(cfg\.godTier\)\s*\?\s*cfg\.godTier\s*:\s*'strong'\)/,
    'Boss tier prefers configured godTier and safely defaults to strong when it is absent');
  assert.match(block[1], /:\s*\(view\?\.tier\s*\?\?\s*workerTierForCurrent\(req\.current\)\)/,
    'workers retain roster tier and current-model inference');
  assert.doesNotMatch(block[1], /req\.isGod\s*\?\s*view\?\.tier/,
    'a Boss roster tier cannot override configured godTier');
  assert.doesNotMatch(block[1], /agentTierOf\(undefined,[\s\S]{0,100}req\.current/,
    'a local or light previous model must not lower the Boss walk');
});

test('Boss picker wiring supplies a tier even when there is no live or dormant roster view', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
  const block = source.match(/const agentPicker = createAgentPicker\(\{([\s\S]*?)\n\}\);/);
  assert.ok(block, 'main wires the agent picker');
  assert.match(block[1], /const cfg = readConfig\(\);[\s\S]*?const tier: Tier = req\.isGod[\s\S]*?agentWalk\(\{ id, isGod: req\.isGod, tier \}/,
    'the no-roster branch uses configured Boss tier or the strong default before agentWalk');
});

for (const [label, current] of [['triage-local', LOCAL], ['light model', FLASH]]) {
  test(`Boss fresh-start pick from ${label} walks strong, medium, light and selects Sol`, () => {
    const result = chooseFrom(current);
    assert.deepEqual(result.walk.tiers, ['strong', 'medium', 'light']);
    assert.deepEqual(result.walk.walk.map((entry) => entry.tier), ['strong', 'medium', 'light', 'light']);
    assert.deepEqual(result.entry, SOL);
  });
}
