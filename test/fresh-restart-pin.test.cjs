'use strict';

// A checkpoint fresh restart pins the agent's current model for that restart only. Live
// 2026-11-26: Charmander's checkpoint restart pinned Fable, and the pin still held when
// Charmander next started fresh on an image-making card, so the art walk (Astra first)
// never ran.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');

const NOW = Date.parse('2026-11-26T06:00:00Z');
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const TIERS = { top: [ASTRA, FABLE], strong: [FABLE, OPUS], medium: [], light: [] };
const always = () => true;

function rig() {
  const s = { restarts: [] };
  const sw = createModelSwitcher({
    now: () => NOW,
    agent: (id) => (id === 'w' ? { id: 'w', name: 'W', isGod: false, current: FABLE, walk: [FABLE, OPUS], live: true } : null),
    quiet: () => true,
    closing: () => false,
    choices: () => [FABLE, OPUS, ASTRA],
    persistPin: () => {},
    persistEngine: () => {},
    restart: async (id, from, to) => { s.restarts.push({ id, from, to }); return true; },
    ledger: () => {}
  });
  return { s, sw };
}

const startFresh = (sw, kind) => pickAgentEntry({
  walk: resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: NOW, ...(kind ? { kind } : {}) }),
  candidateOf: (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` }),
  readings: {},
  nowMs: NOW,
  pin: sw.pinnedEntry('w', always)
});

test('a checkpoint restart keeps its own fresh start on the current model', async () => {
  const { sw } = rig();
  await sw.freshRestart('w', 'checkpoint');
  const p = startFresh(sw, 'image-making');
  assert.equal(p.pinned, true);
  assert.deepEqual(p.entry, FABLE);
});

test('after that restart, an art card starts on the top tier, not the old pin', async () => {
  const { sw } = rig();
  await sw.freshRestart('w', 'checkpoint');
  startFresh(sw);
  const p = startFresh(sw, 'image-making');
  assert.notEqual(p.pinned, true, p.reason);
  assert.deepEqual(p.entry, ASTRA, p.reason);
  assert.equal(p.tier, 'top');
});

test('a deliberate switch still pins across fresh starts', async () => {
  const { sw } = rig();
  await sw.switchAgentModel('w', OPUS, 'desktop');
  startFresh(sw);
  const p = startFresh(sw, 'image-making');
  assert.equal(p.pinned, true);
  assert.deepEqual(p.entry, OPUS);
});
