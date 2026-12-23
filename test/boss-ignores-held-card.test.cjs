'use strict';

// A card the Boss only holds decides nothing about its model. 2026-12-22 17:33 CST: a fresh Boss start held an
// art card (splat, hard) with Codex spent, and the pick put the Boss on Haiku.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createAgentPicker, claudeFallback, resumeEntryOnTier } = loadTs('src/main/agentPick.ts');
const { resolveAgentWalk, artWalkSettings } = loadTs('src/shared/modelTiers.ts');
const { entryExclusion } = loadTs('src/shared/modelBalance.ts');

const NOW = Date.parse('2026-12-22T23:33:28Z');
const claude = (model) => ({ provider: 'claude', model });
const OPUS = claude('claude-opus-5-6');
const SONNET = claude('claude-sonnet-5-6');
const HAIKU = claude('claude-haiku-5-5');
const FABLE = claude('claude-fable-5-2');
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const TIERS = { top: [FABLE], strong: [OPUS, SOL], medium: [SONNET], light: [LUNA, HAIKU] };
const reading = (percent) => ({ percent, rankPercent: percent, rankWindow: '7d', window: '7d' });

function pick({ isGod, card, claudePercent = 60 }) {
  const exclusion = (e) => entryExclusion(e, { unity: false, extraDirs: 0, isGod });
  return createAgentPicker({
    now: () => NOW,
    nextCard: () => ({ id: 'held', title: 'Held card', status: 'doing', ...card }),
    walk: (_id, step, _card, req) => resolveAgentWalk({
      tiers: TIERS, agentTier: 'strong', isGod: !!req.isGod, nowMs: NOW, exclusion, kind: step?.kind,
      ...artWalkSettings({ artProvider: 'codex' })
    }),
    pin: () => null,
    usable: (_id, e) => e.provider !== 'codex' && !exclusion(e),
    exclusion: (_id, e) => exclusion(e),
    readings: () => ({ claude: reading(claudePercent), codex: reading(100) }),
    candidateOf: (_id, e) => ({ engine: e.provider, label: `${e.provider}/${e.model}` }),
    fallback: () => claudeFallback(TIERS, isGod).filter((e) => !exclusion(e)),
    ledger: () => {},
    reportPin: () => {}
  }).choose({ agentId: isGod ? 'god' : 'w', isGod, current: OPUS });
}

for (const kind of ['splat', 'visual-judgment', 'image-making']) {
  test(`the Boss holding a ${kind} card with Codex spent stays on its own tier`, () => {
    const r = pick({ isGod: true, card: { kind } });
    assert.deepEqual(r.entry, OPUS, r.reason);
  });
}

test('a held card that names an engine does not move the Boss', () => {
  const card = { kind: 'code', engine: 'claude/claude-haiku-5-5' };
  assert.deepEqual(pick({ isGod: true, card }).entry, OPUS);
  assert.deepEqual(pick({ isGod: false, card }).entry, HAIKU, 'a worker still follows its card');
});

test('a worker on the same art card still goes to Fable', () => {
  assert.deepEqual(pick({ isGod: false, card: { kind: 'splat' } }).entry, FABLE);
});

test('the Boss falls back to its strongest Claude model, a worker to the cheapest', () => {
  assert.deepEqual(claudeFallback(TIERS, true), [FABLE, OPUS, SONNET, HAIKU]);
  assert.deepEqual(claudeFallback(TIERS), [HAIKU, SONNET, OPUS, FABLE]);
});

test('a Boss recorded on a lighter model resumes its session on the model its tier picks', () => {
  assert.deepEqual(resumeEntryOnTier(HAIKU, true, () => OPUS), OPUS);
  assert.deepEqual(resumeEntryOnTier(HAIKU, true, () => SOL), HAIKU, 'another engine cannot reopen the session');
  assert.deepEqual(resumeEntryOnTier(HAIKU, true, () => null), HAIKU);
  assert.deepEqual(resumeEntryOnTier(HAIKU, false, () => { throw new Error('a worker is not picked again'); }), HAIKU);
});

test('main resumes and falls back through the Boss-aware helpers', () => {
  const src = require('../test-support/main-source.cjs').indexSource();
  const h = src.slice(src.indexOf("ipcMain.handle('engine:chooseForAgent'"));
  assert.match(h.slice(0, 4000), /resumeEntryOnTier\(recordedEntry, isGod, /);
  assert.match(src, /claudeFallback\(parseModelTiers\(readConfig\(\)\.modelTiers\), isGod\)/);
});
