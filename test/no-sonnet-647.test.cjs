'use strict';
// Card 647: game design and writing never run on a Sonnet model (Lime 2026-12-21).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const src = (p) => loadTs(`src/${p}`);
const { resolveAgentWalk, liftOffSonnet } = src('shared/modelTiers.ts');
const { noSonnetWork } = src('shared/noSonnet.ts');
const { pickAgentEntry } = src('main/tierPick.ts');
const { restartResumeEntry, createAgentPicker } = src('main/agentPick.ts');
const { cardWalkFields } = src('shared/modelTiers.ts');
const { launchOffSonnet } = src('main/workerLaunch.ts');
const { defaultEnginesForKind, spawnRequestEngines } = src('main/engineChoice.ts');

const claude = (model) => ({ provider: 'claude', model });
const SONNET = claude('claude-sonnet-5-6');
const OPUS = claude('claude-opus-5-6');
const NEON = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
const TIERS = { top: [claude('claude-fable-5-2')], strong: [OPUS], medium: [SONNET], light: [claude('claude-haiku-5-5')] };

// Neon leads writing only while the live tiers hold an antigravity entry (Lime 2026-12-22, agy off).
const AGY = { provider: 'antigravity', model: 'gemini-3-5-flash-high' };
const AGY_TIERS = { ...TIERS, light: [...TIERS.light, AGY] };

const walkFor = (card, extra = {}) => resolveAgentWalk({
  tiers: AGY_TIERS, agentTier: 'medium', difficulty: card.difficulty, nowMs: 0, kind: card.kind,
  noSonnet: noSonnetWork(card), ...extra
});
const pick = (walk, extra = {}) => pickAgentEntry({
  walk, readings: {}, nowMs: 0, candidateOf: (e) => ({ engine: e.provider, blocked: false }), ...extra
});

test('a WWR research card for the Game Designer starts above Sonnet at normal difficulty', () => {
  const card = { project: 'WWR', kind: 'research', role: 'Game Designer', difficulty: 'normal' };
  assert.deepEqual(pick(walkFor(card)).entry, OPUS);
  // The project alone is enough: nobody has to assign the designer.
  assert.deepEqual(pick(walkFor({ ...card, role: 'Software Developer' })).entry, OPUS);
  assert.deepEqual(pick(walkFor({ role: 'Game Designer', kind: 'code' })).entry, OPUS);
});

test('a design-marked card ignores a Sonnet pin, card engine and recorded session', () => {
  const walk = walkFor({ project: 'WWR', kind: 'game-design' });
  for (const extra of [{ pin: SONNET, pinSource: 'manual' }, { cardEngine: SONNET }]) {
    const p = pick(walk, extra);
    assert.deepEqual(p.entry, OPUS);
    assert.match(p.reason, /Sonnet never runs game design work/);
  }
  const recorded = { engine: 'claude', model: SONNET.model };
  assert.equal(restartResumeEntry(recorded, SONNET, false, () => null, 'game design'), null);
});

test('a full tier above Sonnet waits instead of dropping back', () => {
  const p = pick(walkFor({ kind: 'writing', difficulty: 'easy' }), { candidateOf: () => ({ blocked: true }) });
  assert.equal(p.entry, null);
});

test('a code card is unchanged', () => {
  const card = { project: 'WWR', kind: 'code', difficulty: 'normal', role: 'Software Developer' };
  assert.equal(noSonnetWork(card), undefined);
  assert.deepEqual(pick(walkFor(card)).entry, SONNET);
});

test('writing starts on Neon, and goes to a non-Sonnet model when Neon has no quota', () => {
  const walk = walkFor({ kind: 'writing' });
  assert.deepEqual(pick(walk).entry, NEON);
  const out = pick(walk, { candidateOf: (e) => ({ engine: e.provider, blocked: e.provider === 'antigravity' }) });
  assert.deepEqual(out.entry, OPUS);
});

test('on a video step then a writing step, only the writing step changes model', () => {
  const card = { steps: [{ title: 'clip', kind: 'video' }, { title: 'post', kind: 'writing' }] };
  const at = (done) => {
    const { step } = cardWalkFields({ ...card, stepsDone: done ? [{ step: 1 }] : [] });
    return pick(walkFor({ kind: step.kind }), { pin: SONNET, pinSource: 'manual' }).entry;
  };
  assert.deepEqual(at(0), SONNET);
  assert.deepEqual(at(1), NEON);
});

test('a live Sonnet session is not kept on writing, and a start without Neon is noted on the card once', () => {
  const notes = [];
  const card = { id: 'c1', kind: 'writing' };
  const picker = createAgentPicker({
    now: () => 0, nextCard: () => card, walk: () => walkFor(card), pin: () => null, usable: () => true,
    readings: () => ({}), candidateOf: (_id, e) => ({ engine: e.provider, blocked: e.provider === 'antigravity' }),
    ledger: () => {}, reportPin: () => {}, noteCard: (id, note) => notes.push([id, note])
  });
  const choose = () => picker.choose({ agentId: 'a', isGod: false, current: SONNET, live: true });
  assert.deepEqual(choose().entry, OPUS);
  choose();
  assert.equal(notes.length, 1);
  assert.match(notes[0][1], /not antigravity.*neon/);
});

test('a launch that resolved to Sonnet is moved to the tier above on the same engine', () => {
  const up = launchOffSonnet({ command: 'claude', args: ['--model', SONNET.model] }, 'claude', TIERS, 'writing');
  assert.deepEqual(up.args, ['--model', OPUS.model]);
  // No model flag is the Claude worker default, which is Sonnet.
  assert.deepEqual(launchOffSonnet({ command: 'claude', args: [] }, 'claude', TIERS, 'writing').args, ['--model', OPUS.model]);
  assert.equal(launchOffSonnet({ command: 'claude --model sonnet', args: [] }, 'claude', TIERS, 'writing').command, `claude --model ${OPUS.model}`);
  assert.deepEqual(liftOffSonnet(AGY_TIERS, { provider: 'antigravity', model: 'claude-sonnet-4-6' }), NEON);
  const same = { command: 'claude', args: ['--model', SONNET.model] };
  assert.equal(launchOffSonnet(same, 'claude', TIERS, undefined), same);
});

test('a manual Sonnet pick on design or writing work is neither offered nor accepted', () => {
  const engine = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/main/mainEngine.ts'), 'utf8');
  assert.match(engine, /exclusion: \(id, e\) => exclusionFor\(id, isGodAgent\(id\)\)\(e\) \|\| sonnetPickRefusal\(id, e\)/);
  assert.match(engine, /allowedModelEntries\(agentId, a\.isGod, entries\)\.allowed\.filter\(\(e\) => !sonnetPickRefusal\(agentId, e\)\)/);
  // A headless wake is judged on its own lead card, not on whichever card the agent has next.
  const brokers = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/main/mainBrokers.ts'), 'utf8');
  assert.match(brokers, /noSonnetFor\(id, card\)/);
});

const off = (card) => walkFor(card, { tiers: TIERS });
const noteRun = (walk) => {
  const notes = [];
  const card = { id: 'c1', kind: 'writing' };
  const picker = createAgentPicker({
    now: () => 0, nextCard: () => card, walk: () => walk, pin: () => null, usable: () => true,
    readings: () => ({}), candidateOf: (_id, e) => ({ engine: e.provider, blocked: false }),
    ledger: () => {}, reportPin: () => {}, noteCard: (id, note) => notes.push([id, note])
  });
  return { entry: picker.choose({ agentId: 'a', isGod: false, current: SONNET, live: true }).entry, notes };
};

test('with no antigravity tier entry writing starts above Sonnet on Claude, without a note', () => {
  const run = noteRun(off({ kind: 'writing' }));
  assert.deepEqual(run.entry, OPUS);
  assert.deepEqual(run.notes, []);
  assert.ok(off({ kind: 'writing' }).walk.every((w) => w.entry.provider !== 'antigravity'));
  // Putting the entry back brings Neon back.
  assert.deepEqual(noteRun(walkFor({ kind: 'writing' })).entry, NEON);
});

test('image work is untouched by the writing rule with agy on or off', () => {
  for (const walk of [off({ kind: 'image-making' }), walkFor({ kind: 'image-making' })]) {
    assert.equal(walk.noSonnet, undefined);
    assert.equal(walk.writingEntry, undefined);
    assert.ok(walk.walk.every((w) => w.entry.model !== NEON.model));
  }
  // It still goes to agy when agy is there, and Claude only when nothing else is.
  assert.deepEqual(walkFor({ kind: 'image-making' }).walk.map((w) => w.entry), [AGY]);
  assert.ok(off({ kind: 'image-making' }).walk.some((w) => w.entry.model === SONNET.model));
});

test('with agy off nothing lifts or spawns writing onto antigravity', () => {
  assert.equal(liftOffSonnet(TIERS, { provider: 'antigravity', model: 'claude-sonnet-4-6' }), null);
  assert.deepEqual(defaultEnginesForKind('writing', false), ['claude']);
  assert.deepEqual(spawnRequestEngines({ hard: false, kind: 'writing' }, false), ['claude']);
  assert.equal(defaultEnginesForKind('writing', true)[0], 'agy');
  assert.deepEqual(defaultEnginesForKind('image-making', false), defaultEnginesForKind('image-making', true));
});

test('an easy design or writing card starts above Sonnet, never on Sonnet or Haiku', () => {
  for (const kind of ['writing', 'game-design']) {
    const walk = off({ kind, difficulty: 'easy' });
    assert.deepEqual(pick(walk).entry, OPUS, kind);
    assert.ok(walk.walk.every((w) => !/sonnet|haiku/.test(w.entry.model)), kind);
  }
  assert.deepEqual(pick(walkFor({ kind: 'writing', difficulty: 'easy' })).entry, NEON);
  assert.deepEqual(pick(walkFor({ kind: 'game-design', difficulty: 'easy' })).entry, OPUS);
});

test('a Haiku pin, card engine, session or launch is raised like a Sonnet one', () => {
  const HAIKU = TIERS.light[0];
  const walk = off({ kind: 'game-design', difficulty: 'easy' });
  for (const extra of [{ pin: HAIKU, pinSource: 'manual' }, { cardEngine: HAIKU }]) assert.deepEqual(pick(walk, extra).entry, OPUS);
  assert.equal(restartResumeEntry({ engine: 'claude', model: HAIKU.model }, HAIKU, false, () => null, 'writing'), null);
  const card = { id: 'c1', kind: 'writing' };
  const picker = createAgentPicker({
    now: () => 0, nextCard: () => card, walk: () => off(card), pin: () => null, usable: () => true,
    readings: () => ({}), candidateOf: (_id, e) => ({ engine: e.provider, blocked: false }),
    ledger: () => {}, reportPin: () => {}, limitTarget: () => HAIKU
  });
  assert.deepEqual(picker.choose({ agentId: 'a', isGod: false, current: HAIKU, live: true }).entry, OPUS);
  assert.deepEqual(launchOffSonnet({ command: 'claude', args: ['--model', HAIKU.model] }, 'claude', TIERS, 'writing').args, ['--model', OPUS.model]);
});
