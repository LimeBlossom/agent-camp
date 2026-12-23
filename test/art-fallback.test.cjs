'use strict';

// An art step runs on config artProvider (codex) while it has room, then on config artFallback
// (Fable unless set; null waits). Lime 2026-12-22. Image-making still never takes Claude.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { resolveAgentWalk, artWalkSettings } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry, pickByTier, walkGroupOf } = loadTs('src/main/tierPick.ts');
const { limitSwitchPick } = loadTs('src/main/engineChoice.ts');

const NOW = Date.parse('2026-12-22T22:00:00Z');
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-6' };
const ASTRA = { provider: 'codex', model: 'gpt-6.3-astra' };
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
// Fable and Astra share the top tier, as in the live config.
const TIERS = { top: [ASTRA, FABLE], strong: [OPUS, SOL], medium: [{ provider: 'claude', model: 'claude-sonnet-5-6' }], light: [] };
const CODEX_FULL = { codex: { percent: 100, roomAtMs: NOW + 114 * 3_600_000 }, claude: { percent: 58 } };
const CODEX_ROOM = { codex: { percent: 60 }, claude: { percent: 5 } };
const cand = (e) => ({ engine: e.provider, label: e.provider + '/' + e.model });

const walkFor = (kind, over = {}, cfg = { artProvider: 'codex' }) =>
  resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty: 'hard', nowMs: NOW, kind, ...artWalkSettings(cfg), ...over });
const pickFor = (walk, readings) => pickAgentEntry({ walk, candidateOf: cand, readings, nowMs: NOW });

for (const kind of ['splat', 'visual-judgment']) {
  test(kind + ': Codex full picks Fable', () => {
    for (const difficulty of [undefined, 'normal', 'hard']) {
      const pick = pickFor(walkFor(kind, { difficulty }), CODEX_FULL);
      assert.deepEqual(pick.entry, FABLE, String(difficulty));
      assert.match(pick.reason, /art fallback/);
    }
  });

  test(kind + ': Codex with room keeps the step, however idle Claude is', () => {
    assert.equal(pickFor(walkFor(kind), CODEX_ROOM).entry.provider, 'codex');
  });
}

test('the fallback is last and the only Claude entry', () => {
  assert.deepEqual(walkFor('splat').walk.map((w) => w.entry), [ASTRA, SOL, FABLE]);
});

test('a live limit switch leaves full Codex for Fable, and not while Codex has room', () => {
  const walk = walkFor('splat');
  const groups = walk.walk.map((w) => walkGroupOf(walk, w));
  const at = (readings) => walk.walk[pickByTier(groups, walk.walk.map((w) => cand(w.entry)), (l) => limitSwitchPick(l, readings, NOW, {})).index].entry;
  assert.deepEqual(at(CODEX_FULL), FABLE);
  assert.equal(at(CODEX_ROOM).provider, 'codex');
});

test('image-making waits for Codex', () => {
  const walk = walkFor('image-making');
  assert.ok(walk.walk.every((w) => w.entry.provider === 'codex'));
  assert.equal(pickFor(walk, CODEX_FULL).quotaBlocked, true);
});

test('artFallback null waits; another model is used; a malformed one is Fable', () => {
  assert.equal(pickFor(walkFor('splat', {}, { artProvider: 'codex', artFallback: null }), CODEX_FULL).quotaBlocked, true);
  assert.deepEqual(pickFor(walkFor('splat', {}, { artProvider: 'codex', artFallback: OPUS }), CODEX_FULL).entry, OPUS);
  assert.deepEqual(artWalkSettings({ artProvider: 'codex', artFallback: 'nonsense' }).artFallback, FABLE);
  assert.deepEqual(artWalkSettings({ artProvider: null }), {});
});

test('an agent barred from Fable does not get it', () => {
  const walk = walkFor('splat', { exclusion: (e) => (e.model === FABLE.model ? 'the Boss never runs Fable' : null) });
  assert.ok(!walk.walk.some((w) => w.entry.model === FABLE.model));
  assert.ok(walk.excluded.some((x) => x.entry.model === FABLE.model && /never runs Fable/.test(x.reason)));
});

test('a reservation still keeps art on its reserved engine', () => {
  const walk = walkFor('splat', { reservations: [{ provider: 'codex', kinds: ['splat'], until: '2026-12-30T00:00:00Z' }] });
  assert.ok(walk.walk.every((w) => w.entry.provider === 'codex'));
});

test('non-art work gains neither Codex nor Fable', () => {
  const walk = walkFor('code');
  assert.ok(!walk.walk.some((w) => w.entry.provider === 'codex' || w.entry.model === FABLE.model));
});
