'use strict';

// Lime 2026-12-11 14:12 CST: the Boss never runs on Fable. The Boss's walk has no Fable
// entry (the next non-Fable entry of its tier wins instead), and a card engine or manual
// pick naming Fable for the Boss is refused with the reason. Workers keep Fable.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { entryExclusion } = loadTs('src/shared/modelBalance.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');

const NOW = Date.parse('2026-12-11T20:30:00Z');
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-5' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const TIERS = { top: [FABLE], strong: [FABLE, OPUS], medium: [SONNET], light: [LUNA] };
const ONLY_FABLE_STRONG = { top: [FABLE], strong: [FABLE], medium: [SONNET], light: [LUNA] };
const placement = (isGod) => ({ unity: false, extraDirs: 0, isGod });
const exclusion = (isGod) => (e) => entryExclusion(e, placement(isGod));
const isFable = (e) => !!e && /fable/i.test(e.model ?? '');
const reading = (percent) => ({ percent, rankPercent: percent, rankWindow: '7d', window: '7d' });

function picker(tiers, opts = {}) {
  return createAgentPicker({
    now: () => NOW,
    nextCard: () => ({ id: 'c', title: 'C', kind: 'code', status: 'todo', ...(opts.engine ? { engine: opts.engine } : {}) }),
    walk: (_id, step, _card, req) => resolveAgentWalk({
      tiers, agentTier: 'strong', isGod: !!req.isGod, nowMs: NOW,
      difficulty: req.isGod ? undefined : step?.difficulty, exclusion: exclusion(!!req.isGod), kind: step?.kind
    }),
    pin: () => null,
    usable: (id, e) => !exclusion(id === 'god')(e),
    exclusion: (id, e) => exclusion(id === 'god')(e),
    readings: () => ({ claude: reading(10), codex: reading(10) }),
    candidateOf: (_id, e) => ({ engine: e.provider, label: e.provider + '/' + e.model }),
    fallback: () => [],
    ledger: () => {},
    reportPin: () => {}
  });
}

test('entryExclusion refuses a Fable model for the Boss with the ruling, not for a worker', () => {
  assert.match(entryExclusion(FABLE, placement(true)) ?? '', /never runs on Fable/);
  assert.match(entryExclusion({ provider: 'antigravity', model: 'Claude Fable 5.2 (Thinking)' }, placement(true)) ?? '', /never runs on Fable/);
  assert.equal(entryExclusion(FABLE, placement(false)), null);
  assert.equal(entryExclusion(OPUS, placement(true)), null);
});

test('the Boss walk over a strong tier led by Fable has no Fable entry and picks Opus', () => {
  const walk = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', isGod: true, nowMs: NOW, exclusion: exclusion(true) });
  assert.ok(!walk.walk.some((w) => isFable(w.entry)), JSON.stringify(walk.walk));
  assert.ok(walk.excluded.some((x) => isFable(x.entry) && /never runs on Fable/.test(x.reason)));
  const r = picker(TIERS).choose({ agentId: 'god', isGod: true, current: FABLE });
  assert.deepEqual(r.entry, OPUS, r.reason);
});

test('a Boss strong tier holding only Fable still picks a non-Fable model', () => {
  const r = picker(ONLY_FABLE_STRONG).choose({ agentId: 'god', isGod: true, current: FABLE });
  assert.ok(r.entry && !isFable(r.entry), r.reason + ' ' + JSON.stringify(r.entry));
});

test('a worker pick over the same tiers is unchanged: Fable first', () => {
  const walk = resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', isGod: false, nowMs: NOW, exclusion: exclusion(false) });
  const strong = walk.walk.filter((w) => w.tier === 'strong').map((w) => w.entry);
  assert.deepEqual(strong, [FABLE, OPUS]);
  assert.ok(!walk.excluded.some((x) => isFable(x.entry)));
});

test('a card engine naming Fable for the Boss is refused with the reason', () => {
  const r = picker(TIERS, { engine: 'claude/claude-fable-5-2' }).choose({ agentId: 'god', isGod: true, current: OPUS });
  assert.ok(!isFable(r.entry), r.reason);
  assert.match(r.reason, /card engine claude\/claude-fable-5-2 refused: .*never runs on Fable/);
  const w = picker(TIERS, { engine: 'claude/claude-fable-5-2' }).choose({ agentId: 'w', isGod: false, current: OPUS });
  assert.deepEqual(w.entry, FABLE, w.reason);
});

function switcher() {
  const agents = {
    god: { id: 'god', name: 'Boss', isGod: true, current: OPUS, walk: [OPUS], live: false },
    w: { id: 'w', name: 'W', isGod: false, current: OPUS, walk: [FABLE, OPUS], live: false }
  };
  const pins = [];
  const sw = createModelSwitcher({
    now: () => NOW,
    agent: (id) => agents[id] ?? null,
    quiet: () => true,
    closing: () => false,
    choices: (id) => [FABLE, OPUS, SONNET].filter((e) => !exclusion(id === 'god')(e)),
    exclusion: (id, e) => exclusion(id === 'god')(e),
    persistPin: (id, e) => pins.push({ id, e }),
    persistEngine: () => {},
    restart: async () => true,
    ledger: () => {}
  });
  return { sw, pins };
}

test('a manual Fable pick for the Boss is refused with a message that says why', async () => {
  const { sw, pins } = switcher();
  const r = await sw.switchAgentModel('god', FABLE, 'desktop', { confirmBoss: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /claude\/claude-fable-5-2.*never runs on Fable/);
  assert.equal(pins.length, 0);
  const w = await sw.switchAgentModel('w', FABLE, 'desktop');
  assert.equal(w.ok, true, w.error);
});

test('main wires the exclusion into the agent picker and the model switcher', () => {
  const src = require('../test-support/main-source.cjs').indexSource();
  const pick = src.slice(src.indexOf('const agentPicker = createAgentPicker('));
  assert.match(pick.slice(0, 3000), /exclusion: \(id, e\) => exclusionFor\(id, isGodAgent\(id\)\)\(e\)/);
  const sw = src.slice(src.indexOf('const modelSwitcher = createModelSwitcher('));
  assert.match(sw.slice(0, 4000), /exclusion: \(id, e\) => exclusionFor\(id, isGodAgent\(id\)\)\(e\)/);
});

const { restartResumeEntry } = loadTs('src/main/agentPick.ts');

test('a Boss recorded on Fable before the ruling does not resume on it after a restart', () => {
  const refused = exclusion(true);
  const rec = (model) => ({ engine: 'claude', ...(model ? { model } : {}) });
  assert.equal(restartResumeEntry(rec(FABLE.model), undefined, true, refused), null);
  assert.equal(restartResumeEntry(rec(OPUS.model), FABLE, true, refused), null);
  assert.deepEqual(restartResumeEntry(rec(OPUS.model), undefined, true, refused), OPUS);
  assert.deepEqual(restartResumeEntry(rec(FABLE.model), undefined, false, exclusion(false)), FABLE);
  assert.equal(restartResumeEntry(null, OPUS, true, refused), null);
});

test('main resumes through restartResumeEntry before agentPicker.choose', () => {
  const src = require('../test-support/main-source.cjs').indexSource();
  const h = src.slice(src.indexOf("ipcMain.handle('engine:chooseForAgent'"));
  assert.match(h.slice(0, h.indexOf('agentPicker.choose(')), /restartResumeEntry\(recorded, current, isGod, exclusionFor\(agentId, true\)\)/);
});
