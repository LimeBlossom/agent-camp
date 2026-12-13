'use strict';
/** Lime 2026-12-04: a worker has no tier of its own. Its fresh-session walk starts from the card's or step's
 *  difficulty alone (easy=light, normal/absent=medium, hard=strong); only the Boss walks from `godTier`. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');
const { tierWalk, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const SEND_BACK = { reason: 'send-back', detail: 'more than minor' };
const AGENT_TIERS = ['light', 'medium', 'strong'];

test('a worker starts from difficulty alone, whatever tier is stored on it', () => {
  for (const stored of AGENT_TIERS) {
    assert.deepEqual(tierWalk(stored, 'easy'), ['light', 'medium', 'strong'], `easy / ${stored}`);
    assert.deepEqual(tierWalk(stored, 'normal'), ['medium', 'light', 'strong'], `normal / ${stored}`);
    assert.deepEqual(tierWalk(stored, undefined), ['medium', 'light', 'strong'], `absent / ${stored}`);
    assert.deepEqual(tierWalk(stored, 'hard'), ['strong'], `hard / ${stored}`);
  }
});

test('escalation still puts one tier above the failed model first; art kinds put top first', () => {
  assert.deepEqual(tierWalk('light', 'normal', { ...SEND_BACK, tier: 'strong' }), ['strong', 'medium', 'light']);
  assert.deepEqual(tierWalk('light', 'hard', SEND_BACK), ['top', 'strong']);
  for (const kind of ['splat', 'visual-judgment', 'image-making']) {
    assert.deepEqual(tierWalk('light', 'normal', undefined, kind), ['top', 'medium', 'light', 'strong'], kind);
  }
});

test('the Boss still walks from godTier', () => {
  assert.deepEqual(tierWalk('strong', 'normal', undefined, undefined, true), ['strong', 'medium', 'light']);
  assert.deepEqual(tierWalk('medium', 'normal', undefined, undefined, true), ['medium', 'light']);
  assert.deepEqual(tierWalk('light', 'normal', undefined, undefined, true), ['light']);
});

const E = (m) => ({ provider: 'claude', model: m });
const TIERS = { top: [E('fable')], strong: [E('opus')], medium: [E('sonnet')], light: [E('haiku')] };

test('resolveAgentWalk: a worker walk ignores agentTier; the Boss walk honours it', () => {
  const models = (w) => w.walk.map((x) => x.entry.model);
  assert.deepEqual(models(resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', nowMs: 0 })), ['sonnet', 'haiku', 'opus']);
  assert.deepEqual(models(resolveAgentWalk({ tiers: TIERS, agentTier: 'light', difficulty: 'easy', nowMs: 0 })), ['haiku', 'sonnet', 'opus']);
  assert.deepEqual(models(resolveAgentWalk({ tiers: TIERS, agentTier: 'light', difficulty: 'hard', nowMs: 0 })), ['opus']);
  assert.deepEqual(models(resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', isGod: true, nowMs: 0 })), ['opus', 'sonnet', 'haiku']);
});

test('the Edit Agent modal previews the difficulty-driven walk and offers no worker tier control', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/EditAgentModal.tsx'), 'utf8');
  assert.match(src, /agent\.isGod \? \(\s*<div[^]{0,120}data-testid="agent-tier"[^]{0,200}AGENT_TIERS\.map/);
  assert.match(src, /agent-tier-walk/);
  assert.match(src, /agent\.isGod/);
});

test('prompt text states the new mapping', () => {
  const root = path.join(__dirname, '..');
  const boss = hiveSource();
  assert.match(boss, /easy on the light tier[^]*normal or absent on the medium tier[^]*no tier of its own/i);
});

// ---- review fixes: Sol step labels, worker pick paths, worker tier refusal ----
const { walkStepLabel } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry, walkGroupOf } = loadTs('src/main/tierPick.ts');
const NOW = Date.parse('2026-12-04T12:00:00Z');
const OPUS = E('claude-opus-5-5'), SONNET = E('claude-sonnet-5-5'), HAIKU = E('claude-haiku-5-5');
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const SOLTIERS = { top: [], strong: [OPUS, SOL], medium: [SONNET], light: [HAIKU] };
const cand = (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` });
const SPENT = { percent: 100, roomAtMs: NOW + 60_000 };
const picked = (walk, readings = {}) => pickAgentEntry({ walk, candidateOf: cand, readings, nowMs: NOW });

test('a worker walk with Sol in Strong labels the Sol step apart from the later Strong step', () => {
  const walk = resolveAgentWalk({ tiers: SOLTIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW });
  assert.deepEqual(walk.tiers, ['medium', 'strong', 'light', 'strong']);
  assert.equal(walk.solAt, 1);
  const labels = walk.tiers.map((_, i) => walkStepLabel(walk, i));
  assert.deepEqual(labels, ['Medium', 'Strong (Sol fallback)', 'Light', 'Strong']);
  assert.equal(new Set(labels).size, labels.length);
  assert.deepEqual(walk.walk.map((w) => w.entry.model), ['claude-sonnet-5-5', 'gpt-6.2-sol', 'claude-haiku-5-5', 'claude-opus-5-5']);
  // Without Sol there is no extra step.
  const plain = resolveAgentWalk({ tiers: { ...SOLTIERS, strong: [OPUS] }, agentTier: 'strong', nowMs: NOW });
  assert.deepEqual(plain.tiers, ['medium', 'light', 'strong']);
  assert.equal(plain.solAt, undefined);
});

test('pickAgentEntry for a worker: spent Medium falls to Sol, named as its own tier group', () => {
  const walk = resolveAgentWalk({ tiers: SOLTIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW });
  const pick = picked(walk, { 'claude-sonnet-5-5': SPENT });
  assert.deepEqual(pick.entry, SOL);
  assert.match(pick.reason, /tier medium: no entry has room/);
  assert.match(pick.reason, /tier strong \(Sol fallback\):/);
  assert.doesNotMatch(pick.reason, /tier strong:/);
  assert.deepEqual(walk.walk.map((w) => walkGroupOf(walk, w)), ['medium', 'strong (Sol fallback)', 'light', 'strong']);
});

test('pickAgentEntry for a worker: everything spent waits and names both Strong groups apart', () => {
  const walk = resolveAgentWalk({ tiers: SOLTIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW });
  const pick = picked(walk, { 'claude-sonnet-5-5': SPENT, 'gpt-6.2-sol': SPENT, 'claude-haiku-5-5': SPENT, 'claude-opus-5-5': SPENT });
  assert.equal(pick.entry, null);
  assert.equal(pick.quotaBlocked, true);
  assert.match(pick.reason, /tier strong \(Sol fallback\): /);
  assert.match(pick.reason, /tier strong: /);
});

test('a worker with a reservation: reserved entry goes first, a reserved-away one is skipped', () => {
  const reserve = (e, kinds) => ({ provider: e.provider, model: e.model, kinds, until: '2027-01-01T00:00:00Z' });
  const forKind = resolveAgentWalk({ tiers: SOLTIERS, agentTier: 'strong', difficulty: 'normal', kind: 'video', nowMs: NOW, reservations: [reserve(OPUS, ['video'])] });
  assert.equal(forKind.walk[0].entry.model, 'claude-opus-5-5');
  assert.equal(forKind.walk[0].preferred, true);
  assert.equal(picked(forKind).entry.model, 'claude-opus-5-5');
  const away = resolveAgentWalk({ tiers: SOLTIERS, agentTier: 'strong', difficulty: 'normal', kind: 'code', nowMs: NOW, reservations: [reserve(SOL, ['video'])] });
  assert.equal(away.walk.some((w) => w.entry.model === 'gpt-6.2-sol'), false);
  assert.equal(away.reservedAway.length, 1);
  // The Sol step is gone, so its group is gone too.
  assert.deepEqual(picked(away, { 'claude-sonnet-5-5': SPENT }).entry, HAIKU);
});

test('a worker whose engines are all excluded gets an empty walk, no widening, and keeps its current engine', () => {
  for (const difficulty of [undefined, 'easy', 'hard']) {
    const walk = resolveAgentWalk({ tiers: SOLTIERS, agentTier: 'strong', difficulty, nowMs: NOW, exclusion: () => 'cannot run here' });
    assert.equal(walk.walk.length, 0);
    assert.equal(walk.widened, undefined);
    assert.equal(new Set(walk.tiers).size, difficulty === 'hard' ? 1 : 3);
    const pick = picked(walk);
    assert.equal(pick.entry, null);
    if (difficulty === 'hard') assert.equal(pick.quotaBlocked, true);
    else { assert.equal(pick.quotaBlocked, false); assert.match(pick.reason, /every entry is ruled out; keeping the current engine/); }
  }
});

test('only the Boss widens: its Medium walk adds Strong when nothing on it can run', () => {
  const walk = resolveAgentWalk({ tiers: SOLTIERS, agentTier: 'medium', isGod: true, nowMs: NOW, exclusion: (e) => (e.model === 'claude-opus-5-5' ? null : 'no') });
  assert.match(walk.widened, /widened to strong/);
  assert.equal(walk.walk[0].entry.model, 'claude-opus-5-5');
});

test('agent-config refuses a worker tier with the difficulty reason; the Boss keeps its own', () => {
  const { planAgentConfigMessage } = loadTs('src/shared/modelBalance.ts');
  const agent = (isGod) => ({ id: 'a', isGod, onRoster: true, provider: 'claude', model: 'claude-sonnet-5-5', placement: { unity: false, extraDirs: 0, isGod } });
  const agents = { w: { ...agent(false), id: 'w' }, god: { ...agent(true), id: 'god' } };
  const w = planAgentConfigMessage({ isBoss: true, agents, tiers: SOLTIERS, body: { id: 'w', tier: 'light' } });
  assert.equal(w.ok, false);
  assert.match(w.reason, /difficulty sets the tier/);
  assert.equal(planAgentConfigMessage({ isBoss: true, agents, tiers: SOLTIERS, body: { id: 'god', tier: 'light' } }).ok, true);
});
