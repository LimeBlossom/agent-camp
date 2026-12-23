'use strict';

// Unit art (splat, visual-judgment, image-making) walks top without manual escalation and runs
// on Codex only (Lime 2026-12-11, replacing the 2026-11-22 Fable fallback): with Codex full it waits.

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { tierWalk, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry, escalationLedger } = loadTs('src/main/tierPick.ts');
const { ENGINE_FULL_PERCENT } = loadTs('src/main/engineChoice.ts');
const { WORK_KIND_GUIDE } = loadTs('src/shared/workKind.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { createCard, patchCard, dispatchTask } = loadTs('src/main/campTools.ts');

const NOW = Date.parse('2026-11-22T12:00:00Z');
const PIN = { artProvider: 'codex' };
const ART_KINDS = ['splat', 'visual-judgment', 'image-making'];
const NON_ART_KINDS = ['code', 'research', 'video', undefined];

const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const NEON = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const FLASH = { provider: 'antigravity', model: 'Gemini 3.8 Flash (High)' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };

const LIVE_TIERS = {
  top: [FABLE, ASTRA],
  strong: [OPUS, NEON, SOL],
  medium: [SONNET],
  light: [FLASH, LUNA]
};

const CODEX_ART_RES = [{
  provider: 'codex',
  kinds: ['splat', 'visual-judgment', 'image-making'],
  until: '2026-11-26T00:00:00Z',
  note: 'Astra splat work'
}];

// Provider-level meter (matches Camp's engineFor: all Codex models share 'codex', all Claude models share 'claude').
const providerCand = (e) => ({ engine: e.provider, label: `${e.provider}/${e.model}` });
// Per-model meter for testing fallback inside top/strong when Fable specifically is full.
const modelCand = (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` });
const models = (walk) => walk.walk.map((w) => w.entry.model);

test('art kinds imply top in tierWalk without manual escalation across difficulties and agent tiers', () => {
  for (const kind of ART_KINDS) {
    for (const agentTier of ['strong', 'medium', 'light']) {
      for (const difficulty of [undefined, 'easy', 'normal', 'hard']) {
        const walk = tierWalk(agentTier, difficulty, undefined, kind);
        assert.equal(walk[0], 'top', `${kind} / ${agentTier} / ${difficulty} should start on top`);
      }
    }
  }
});

test('art kind with Codex free picks Codex (Astra) first from top via reservation, with no manual escalation', () => {
  for (const kind of ART_KINDS) {
    const walk = resolveAgentWalk({
      tiers: LIVE_TIERS,
      agentTier: 'medium',
      difficulty: 'hard',
      nowMs: NOW,
      reservations: CODEX_ART_RES,
      kind
    });
    assert.equal(walk.escalated, undefined, `${kind}: no manual escalation`);
    assert.equal(walk.walk[0].entry.model, 'gpt-6.2-astra', `${kind}: Astra first`);
    assert.equal(walk.walk[0].tier, 'top');
    assert.equal(walk.walk[0].preferred, true);

    const pick = pickAgentEntry({
      walk,
      candidateOf: providerCand,
      readings: { codex: { percent: 10 }, claude: { percent: 10 }, antigravity: { percent: 10 } },
      nowMs: NOW
    });
    assert.equal(pick.entry.model, 'gpt-6.2-astra', `${kind}: picks Astra when Codex is free`);
    assert.equal(pick.tier, 'top');
    assert.deepEqual(escalationLedger(walk, pick), {}, `${kind}: unescalated art pick records no escalation`);
  }
});

test('without artProvider, art keeps the Codex-then-Fable walk', () => {
  const walk = resolveAgentWalk({ tiers: LIVE_TIERS, agentTier: 'strong', difficulty: 'hard', nowMs: NOW, kind: 'splat' });
  assert.ok(models(walk).includes('claude-fable-5-2'));
});


test('art kind walks Codex entries only: no Fable, no Claude or Antigravity fallback', () => {
  for (const kind of ART_KINDS) {
    for (const difficulty of [undefined, 'normal', 'hard']) {
      for (const reservations of [CODEX_ART_RES, []]) {
        const walk = resolveAgentWalk({ tiers: LIVE_TIERS, agentTier: 'strong', difficulty, nowMs: NOW, reservations, kind, ...PIN });
        assert.equal(walk.escalated, undefined);
        assert.ok(walk.walk.length > 0, `${kind} (${difficulty}): Codex is on the walk`);
        assert.deepEqual([...new Set(walk.walk.map((w) => w.entry.provider))], ['codex'], `${kind} (${difficulty}): ${models(walk)}`);
        assert.equal(walk.walk[0].entry.model, 'gpt-6.2-astra');
      }
    }
  }
});

test('art kind with Codex full picks no other provider', () => {
  const walk = resolveAgentWalk({ tiers: LIVE_TIERS, agentTier: 'strong', difficulty: 'hard', nowMs: NOW, reservations: CODEX_ART_RES, kind: 'splat', ...PIN });
  const pick = pickAgentEntry({
    walk,
    candidateOf: providerCand,
    readings: { codex: { percent: 100 }, claude: { percent: 10 }, antigravity: { percent: 10 } },
    nowMs: NOW
  });
  assert.notEqual(pick.entry?.provider, 'claude');
  assert.notEqual(pick.entry?.provider, 'antigravity');
});

test('art kind for an agent that cannot run Codex is blocked, not sent to Fable', () => {
  const walk = resolveAgentWalk({
    tiers: LIVE_TIERS, agentTier: 'strong', difficulty: 'hard', nowMs: NOW, kind: 'image-making', ...PIN,
    exclusion: (e) => (e.provider === 'codex' ? 'no codex here' : null)
  });
  assert.deepEqual(walk.walk, []);
  assert.match(walk.blocked, /codex only/);
});

test('Codex runs art only: non-art walks have no Codex entry and no Sol step, for workers and the Boss', () => {
  for (const kind of NON_ART_KINDS) {
    for (const difficulty of [undefined, 'easy', 'normal', 'hard']) {
      for (const isGod of [false, true]) {
        const walk = resolveAgentWalk({ tiers: LIVE_TIERS, agentTier: 'strong', isGod, difficulty, nowMs: NOW, kind, ...PIN });
        assert.ok(!walk.walk.some((w) => w.entry.provider === 'codex'), `${kind}/${difficulty}/god=${isGod}: ${models(walk)}`);
        assert.equal(walk.mediumFallback, undefined);
      }
    }
  }
});

test('a non-art step for an agent that can only run Codex is blocked, not run on Codex', () => {
  const walk = resolveAgentWalk({
    tiers: LIVE_TIERS, agentTier: 'strong', difficulty: 'normal', nowMs: NOW, kind: 'code', ...PIN,
    exclusion: (e) => (e.provider === 'codex' ? null : 'codex-only agent')
  });
  assert.deepEqual(walk.walk, []);
  assert.match(walk.blocked, /runs art only/);
});

test('reservation preferred list includes top entries for its reserved kind even without escalation', () => {
  const videoRes = [{ provider: 'codex', model: 'gpt-6.2-astra', kinds: ['video'], until: '2026-11-26T00:00:00Z' }];
  const walk = resolveAgentWalk({
    tiers: LIVE_TIERS,
    agentTier: 'medium',
    difficulty: 'normal',
    nowMs: NOW,
    reservations: videoRes,
    kind: 'video'
  });
  assert.equal(walk.walk[0].entry.model, 'gpt-6.2-astra');
  assert.equal(walk.walk[0].tier, 'top');
  assert.equal(walk.walk[0].preferred, true);
  assert.ok(!models(walk).includes('claude-fable-5-2'), 'unreserved top entry stays off non-art walk');
});

test('boundary: non-art kinds never walk top without a hard-card escalation', () => {
  for (const kind of NON_ART_KINDS) {
    for (const agentTier of ['strong', 'medium', 'light']) {
      for (const difficulty of [undefined, 'easy', 'normal', 'hard']) {
        assert.ok(!tierWalk(agentTier, difficulty, undefined, kind).includes('top'), `${kind} / ${agentTier} / ${difficulty}`);
      }
    }
    const walk = resolveAgentWalk({
      tiers: LIVE_TIERS,
      agentTier: 'strong',
      difficulty: 'hard',
      nowMs: NOW,
      reservations: CODEX_ART_RES,
      kind
    });
    assert.ok(!walk.tiers.includes('top'), `${kind}: no top in tiers`);
    assert.ok(!models(walk).includes('claude-fable-5-2'), `${kind}: no Fable on walk`);
    assert.ok(!models(walk).includes('gpt-6.2-astra'), `${kind}: reserved Astra excluded`);
    const pick = pickAgentEntry({
      walk,
      candidateOf: modelCand,
      readings: { 'claude-opus-5-5': { percent: 99 }, 'gemini-4-neon-medium': { percent: 99 }, 'claude-sonnet-5-6': { percent: 10 } },
      nowMs: NOW
    });
    assert.equal(pick.tier, 'strong', `${kind}: the soft usage cutoff still permits an eligible strong model`);
    assert.equal(pick.full, true);
  }
});

// ─── Step 3: art-kind rule, Boss-only kind, and code-kind refusal guard ──────

test('WORK_KIND_GUIDE states unit-art deliverables take an art kind even when Python/Blender', () => {
  assert.match(WORK_KIND_GUIDE, /unit-art deliverables/i);
  assert.match(WORK_KIND_GUIDE, /Python\/Blender/i);
  assert.match(WORK_KIND_GUIDE, /splat, visual-judgment, image-making/);
});

test('kind and kindReason remain Boss-only in task-patch', () => {
  const existing = [{ id: 'c1', title: 'Regular task', project: 'WWR', assignee: 'bulbasaur', status: 'todo' }];
  const r1 = planTaskMessage({ act: 'task-patch', body: { id: 'c1', kind: 'splat' }, sender: 'bulbasaur', isBoss: false, tasks: existing, now: '2026-11-22T23:00:00Z' });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /not allowed.*kind/);
  const r2 = planTaskMessage({ act: 'task-patch', body: { id: 'c1', kindReason: 'override' }, sender: 'bulbasaur', isBoss: false, tasks: existing, now: '2026-11-22T23:00:00Z' });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /not allowed.*kindReason/);
});

test('task-create and task-patch refuse kind "code" on WWR/HoverboardHostile/ChillSeekers art cards unless kindReason is set', () => {
  for (const project of ['WWR', 'HoverboardHostile', 'ChillSeekers']) {
    for (const kw of ['splat', 'felt', 'sprite', 'strip', 'export']) {
      // Title match on task-create
      const cTitle = planTaskMessage({
        act: 'task-create',
        body: { id: `c-${project}-${kw}`, title: `Fix ${kw} pipeline`, project, assignee: 'bulbasaur', kind: 'code' },
        sender: 'god', isBoss: true, tasks: [], now: '2026-11-22T23:00:00Z'
      });
      assert.equal(cTitle.ok, false, `task-create ${project} title "${kw}" should refuse kind code`);
      assert.match(cTitle.reason, /kind "code" refused/);
      assert.match(cTitle.reason, /kindReason/);

      // Description match on task-create
      const cDesc = planTaskMessage({
        act: 'task-create',
        body: { id: `d-${project}-${kw}`, title: 'Adjust pipeline', description: `Re-run ${kw} pass`, project, assignee: 'bulbasaur', kind: 'code' },
        sender: 'god', isBoss: true, tasks: [], now: '2026-11-22T23:00:00Z'
      });
      assert.equal(cDesc.ok, false, `task-create ${project} description "${kw}" should refuse kind code`);

      // Override with kindReason succeeds
      const cOverride = planTaskMessage({
        act: 'task-create',
        body: { id: `o-${project}-${kw}`, title: `Fix ${kw} parser`, project, assignee: 'bulbasaur', kind: 'code', kindReason: 'pure CLI arg parsing, no art output' },
        sender: 'god', isBoss: true, tasks: [], now: '2026-11-22T23:00:00Z'
      });
      assert.equal(cOverride.ok, true, `task-create ${project} with kindReason should pass`);
      assert.equal(cOverride.card.kind, 'code');
      assert.equal(cOverride.card.kindReason, 'pure CLI arg parsing, no art output');

      // Art kind succeeds without kindReason
      const cArt = planTaskMessage({
        act: 'task-create',
        body: { id: `a-${project}-${kw}`, title: `Fix ${kw} output`, project, assignee: 'bulbasaur', kind: 'splat' },
        sender: 'god', isBoss: true, tasks: [], now: '2026-11-22T23:00:00Z'
      });
      assert.equal(cArt.ok, true, `task-create ${project} with kind splat should pass`);
    }
  }

  // task-patch setting kind: 'code' on existing WWR felt card refused without kindReason
  const existing = [{ id: 'wwr-felt-1', title: 'Felt export parity', project: 'WWR', assignee: 'bulbasaur', status: 'todo' }];
  const pRefused = planTaskMessage({
    act: 'task-patch',
    body: { id: 'wwr-felt-1', kind: 'code' },
    sender: 'god', isBoss: true, tasks: existing, now: '2026-11-22T23:00:00Z'
  });
  assert.equal(pRefused.ok, false);
  assert.match(pRefused.reason, /kind "code" refused/);

  // task-patch with kindReason passes
  const pOk = planTaskMessage({
    act: 'task-patch',
    body: { id: 'wwr-felt-1', kind: 'code', kindReason: 'unit test harness only' },
    sender: 'god', isBoss: true, tasks: existing, now: '2026-11-22T23:00:00Z'
  });
  assert.equal(pOk.ok, true);

  // Non-game projects (e.g. PokeCamp) are NOT refused
  const campOk = planTaskMessage({
    act: 'task-create',
    body: { id: 'camp-export-1', title: 'Export metrics', project: 'PokeCamp', ...HARM, assignee: 'bulbasaur', kind: 'code' },
    sender: 'god', isBoss: true, tasks: [], now: '2026-11-22T23:00:00Z'
  });
  assert.equal(campOk.ok, true);

  // Worker status patch on an already-code card is NOT blocked
  const legacyCode = [{ id: 'wwr-old', title: 'Old felt card', project: 'WWR', assignee: 'bulbasaur', status: 'todo', kind: 'code' }];
  const workerStart = planTaskMessage({
    act: 'task-patch',
    body: { id: 'wwr-old', status: 'doing' },
    sender: 'bulbasaur', isBoss: false, tasks: legacyCode, now: '2026-11-22T23:00:00Z'
  });
  assert.equal(workerStart.ok, true);
});

test('campTools createCard, patchCard, and dispatchTask enforce artCodeKindError and forward kindReason', () => {
  const writes = [];
  const writeFileFn = (p, c) => writes.push({ p, c: JSON.parse(c) });

  const cBad = createCard({ title: 'Splat holdout fix', project: 'WWR', assignee: 'bulbasaur', kind: 'code', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(cBad.ok, false);
  assert.match(cBad.error, /kind "code" refused/);
  assert.equal(writes.length, 0);

  const cGood = createCard({ title: 'Splat holdout fix', project: 'WWR', assignee: 'bulbasaur', kind: 'code', kindReason: 'parser only', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(cGood.ok, true);
  assert.equal(cGood.createPayload.body.kindReason, 'parser only');

  const pBad = patchCard({ id: 'c1', title: 'Sprite strip trim', project: 'HoverboardHostile', kind: 'code', outboxDir: '/tmp/o', writeFileFn });
  assert.equal(pBad.ok, false);
  assert.match(pBad.error, /kind "code" refused/);

  const dBad = dispatchTask({
    card: { id: 'c2', title: 'ChillSeekers felt shader', project: 'ChillSeekers', kind: 'code' },
    assignee: 'bulbasaur',
    contract: 'Fix it',
    outboxDir: '/tmp/o',
    writeFileFn
  });
  assert.equal(dBad.ok, false);
  assert.match(dBad.error, /kind "code" refused/);
});
