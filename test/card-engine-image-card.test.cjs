'use strict';

// Lime set an agy engine on an image-making card. artProvider codex kept every other provider off an art card's
// walk, so the engine could never run there. An engine set on an art card now leads its walk, agy runs
// image-making and nothing else (config imageOnlyProviders), and a refused engine leaves its reason on the card.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { spawnRequestEngines } = loadTs('src/main/engineChoice.ts');
const { hardStepEntry, pickAgentEntry, walkGroupOf } = loadTs('src/main/tierPick.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { entryLabel } = loadTs('src/shared/modelEntry.ts');
const { artWalkSettings, cardWalkFields, parseImageOnlyProviders, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const NOW = Date.parse('2026-12-23T12:00:00Z');
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const AGY = { provider: 'antigravity', model: 'gemini-4-hydrogen-high' };
const TIERS = { top: [FABLE], strong: [OPUS, SOL], medium: [SONNET], light: [] };
const TIERS_WITH_AGY = { ...TIERS, top: [AGY, FABLE] };
const PIN = 'antigravity/gemini-4-hydrogen-high';
const CFG = { artProvider: 'codex', imageOnlyProviders: ['antigravity'] };
const IMAGE_ONLY = /antigravity is set to image-making work only/;

const card = (kind, extra = {}) => ({ id: 'c1', title: 'A picture', kind, difficulty: 'hard', status: 'todo', assignee: 'w1', dependsOn: [], engine: PIN, ...extra });
const walkFor = (kind, over = {}, cfg = CFG) =>
  resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', difficulty: 'hard', kind, nowMs: NOW, ...artWalkSettings(cfg), ...over });
const labels = (walk) => walk.walk.map((w) => entryLabel(w.entry));
const candidateOf = (e) => ({ engine: e.model, maxPercent: e.maxPercent ?? 100 });
const pickFor = (walk, over = {}) => pickAgentEntry({ walk, candidateOf, readings: {}, nowMs: NOW, cardEngine: AGY, ...over });

// 1. The engine set on an art card wins over artProvider and the tier lists.

test('an engine set on an image card leads the walk and is picked', () => {
  const walk = walkFor('image-making', { cardEngine: AGY });
  assert.deepEqual(labels(walk), [PIN, 'codex/gpt-6.2-sol']);
  assert.deepEqual(hardStepEntry(walk, AGY), AGY);
  const pick = pickFor(walk);
  assert.deepEqual(pick.entry, AGY);
  assert.equal(pick.cardEngine, true);
  assert.equal(walkGroupOf(walk, walk.walk[0]), 'card engine');
});

test('a card engine with no quota, or blocked, is waited for', () => {
  const walk = walkFor('image-making', { cardEngine: AGY });
  const spent = pickFor(walk, { readings: { [AGY.model]: { percent: 100, roomAtMs: NOW + 60_000 } } });
  const blocked = pickFor(walk, { candidateOf: (e) => ({ ...candidateOf(e), blocked: e.provider === 'antigravity' }) });
  for (const pick of [spent, blocked]) {
    assert.equal(pick.entry, null);
    assert.equal(pick.cardEngineSkipped.waits, true);
  }
});

test('a reservation for the kind does not outrank the card engine, one for other work refuses it', () => {
  const mine = [{ provider: 'codex', kinds: ['image-making'], until: '2027-06-01T00:00:00Z' }];
  assert.deepEqual(labels(walkFor('image-making', { cardEngine: AGY, reservations: mine })), [PIN, 'codex/gpt-6.2-sol']);
  const other = [{ provider: 'antigravity', kinds: ['research'], until: '2027-06-01T00:00:00Z' }];
  assert.match(pickFor(walkFor('image-making', { cardEngine: AGY, reservations: other })).reason, /antigravity reserved until 2027-06-01 for research/);
});

test('a card engine from the tier lists keeps the usage cap set there, listed once', () => {
  const capped = { ...AGY, maxPercent: 50 };
  const walk = walkFor('image-making', { cardEngine: AGY, tiers: { ...TIERS, top: [capped, FABLE] } });
  assert.deepEqual(walk.walk[0].entry, capped);
  assert.equal(labels(walk).filter((l) => l === PIN).length, 1);
});

test('the Boss, and a code step, take no card engine onto the walk', () => {
  assert.ok(!labels(walkFor('image-making', { cardEngine: AGY, isGod: true })).includes(PIN));
  assert.ok(!labels(walkFor('code', { cardEngine: AGY })).includes(PIN));
});

test('main hands the card engine to the walk', () => {
  assert.match(indexSource(), /const cardEngine = onCard \? cardEngineEntry\(card\) : null;/);
});

test('setting the engine on an image card is accepted', () => {
  const { engine, ...stored } = card('image-making');
  const plan = planTaskMessage({
    act: 'task-patch', sender: 'boss', isBoss: true, now: new Date(NOW).toISOString(), tasks: [stored],
    body: { id: 'c1', engine: PIN, engineQuote: 'Use agy for this image.' }
  });
  assert.equal(plan.ok, true);
});

// 2. agy makes images and nothing else.

test('agy from the tier lists walks for image-making and for no other kind', () => {
  assert.ok(labels(walkFor('image-making', { tiers: TIERS_WITH_AGY })).includes(PIN));
  for (const kind of ['splat', 'visual-judgment', 'code', undefined]) {
    const walk = walkFor(kind, { tiers: { ...TIERS_WITH_AGY, strong: [AGY, OPUS, SOL] } });
    assert.ok(!labels(walk).includes(PIN), `${kind} must not run on agy`);
    assert.ok(walk.excluded.some((x) => x.entry.provider === 'antigravity' && IMAGE_ONLY.test(x.reason)), `${kind} says why`);
  }
});

test('agy as the art fallback, or set on a splat card, never takes splat work', () => {
  assert.ok(!labels(walkFor('splat', {}, { ...CFG, artFallback: AGY })).includes(PIN));
  const pick = pickFor(walkFor('splat', { cardEngine: AGY }));
  assert.notDeepEqual(pick.entry, AGY);
  assert.match(pick.reason, IMAGE_ONLY);
});

test('the limit holds with artProvider lifted, and a blocked walk says so', () => {
  const cfg = { artProvider: null, imageOnlyProviders: ['antigravity'] };
  assert.ok(!labels(walkFor('splat', { tiers: TIERS_WITH_AGY }, cfg)).includes(PIN));
  assert.ok(labels(walkFor('image-making', { tiers: TIERS_WITH_AGY }, cfg)).includes(PIN));
  const { blocked } = walkFor('splat', { tiers: { top: [AGY], strong: [], medium: [], light: [] } }, cfg);
  assert.match(blocked, /antigravity set to image-making only/);
  assert.doesNotMatch(blocked, /undefined/);
});

test('the setting: absent, null and [] lift it, and a bad value keeps agy limited', () => {
  for (const off of [undefined, null, []]) assert.deepEqual(parseImageOnlyProviders(off), []);
  assert.deepEqual(parseImageOnlyProviders(['agy']), ['antigravity']);
  assert.deepEqual(parseImageOnlyProviders('antigravity'), ['antigravity']);
  assert.deepEqual(parseImageOnlyProviders(['antigravty']), ['antigravity']);
});

test('a spawn request that names no engine gets agy for image-making only', () => {
  const engines = (kind, cfg = CFG) => spawnRequestEngines({ hard: false, kind }, true, cfg);
  assert.ok(!engines('splat').includes('agy'));
  assert.ok(!engines('code').includes('agy'));
  assert.ok(engines('image-making').includes('agy'));
  assert.ok(engines('splat', { ...CFG, imageOnlyProviders: [] }).includes('agy'));
  assert.match(indexSource(), /spawnRequestEngines\(\{[^}]*\}, agy, cfgSpawn\)/);
});

// 3. The card says why.

test('a card engine set aside for good leaves its reason on the card once, for each card', () => {
  const notes = [];
  let held = card('splat');
  const picker = createAgentPicker({
    now: () => NOW,
    tiers: () => TIERS,
    nextCard: () => held,
    walk: (_id, step, c) => walkFor(step?.kind, { difficulty: cardWalkFields(c).difficulty, cardEngine: AGY }),
    pin: () => null,
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => candidateOf(e),
    ledger: () => {},
    reportPin: () => {},
    noteCard: (id, note) => notes.push({ id, note })
  });
  assert.deepEqual(picker.choose({ agentId: 'w1', isGod: false }).entry, SOL);
  picker.choose({ agentId: 'w1', isGod: false, current: SOL });
  assert.equal(notes.length, 1);
  assert.match(notes[0].note, /engine antigravity\/gemini-4-hydrogen-high not used on /);
  assert.match(notes[0].note, IMAGE_ONLY);
  held = card('splat', { id: 'c2' });
  picker.choose({ agentId: 'w1', isGod: false, current: SOL });
  assert.deepEqual(notes.map((n) => n.id), ['c1', 'c2']);
});

// Review send-back 1: a waiting refusal left no note, and a named spawn engine or a pin still ran agy on other work.

const NOT_INSTALLED = 'agy is not installed';
const NOT_INSTALLED_NOTE = /engine antigravity\/gemini-4-hydrogen-high refused: agy is not installed\. The card waits for it\./;
const noteRig = (over) => {
  const notes = [];
  const picker = createAgentPicker({
    now: () => NOW,
    nextCard: () => card('image-making'),
    walk: (_id, _step, c) => walkFor(cardWalkFields(c).step.kind, { cardEngine: AGY }),
    pin: () => null,
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => candidateOf(e),
    ledger: () => {},
    reportPin: () => {},
    noteCard: (id, note) => notes.push({ id, note }),
    ...over
  });
  return { notes, picker };
};

test('a card engine the agent cannot run leaves its reason on the waiting card once', () => {
  const { notes, picker } = noteRig({ exclusion: (_id, e) => (e.provider === 'antigravity' ? NOT_INSTALLED : null) });
  assert.equal(picker.choose({ agentId: 'w1', isGod: false }).cardEngineWait, true);
  picker.choose({ agentId: 'w1', isGod: false });
  assert.equal(notes.length, 1);
  assert.match(notes[0].note, NOT_INSTALLED_NOTE);
});

// A dormant agent is held before any pick, so the hold writes the note itself.
function dormantRig(held) {
  const ts = require('typescript');
  const source = indexSource();
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const names = ['engineSetOnCard', 'noteCardOnce', 'dormantCardEngine'];
  const bodies = names.map((name) => {
    const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
    assert.ok(node, `production function ${name} exists`);
    return node.getText(ast).replace(/^export /, '');
  }).join('\n');
  const js = ts.transpileModule(bodies, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const { cardEngineSkip, cardEngineNote } = loadTs('src/main/tierPick.ts');
  const bindings = {
    cardEngineSkip, cardEngineNote,
    parseModelEntry: loadTs('src/shared/modelEntry.ts').parseModelEntry,
    isGodAgent: () => false,
    sessionCard: () => held,
    engineReadings: () => ({}),
    exclusionFor: () => () => NOT_INSTALLED,
    candidateFor: (e) => candidateOf(e),
    pinUsable: () => false,
    hive: {
      cardRecord: () => held,
      appendCardNote: (_id, note) => { held.notes = [...(held.notes ?? []), `12-23 12:00 CST ${note}`]; }
    }
  };
  return new Function(...Object.keys(bindings), `${js}\nreturn dormantCardEngine;`)(...Object.values(bindings));
}

test('a dormant hold on a refused card engine notes the card once across beats', () => {
  const held = card('image-making');
  const dormantCardEngine = dormantRig(held);
  const walk = walkFor('image-making', { cardEngine: AGY });
  assert.equal(dormantCardEngine('w1', walk, {}, NOW), 'wait');
  assert.equal(dormantCardEngine('w1', walk, {}, NOW), 'wait');
  assert.equal(held.notes.length, 1);
  assert.match(held.notes[0], NOT_INSTALLED_NOTE);
});

test('a pool candidate assigned to nobody is not noted', () => {
  const queued = card('image-making', { assignee: undefined });
  const dormantCardEngine = dormantRig(queued);
  assert.equal(dormantCardEngine('w1', walkFor('image-making', { cardEngine: AGY }), {}, NOW, queued), 'wait');
  assert.equal(queued.notes, undefined);
});

const stepWalk = (kind, over = {}) => walkFor(kind, { difficulty: 'normal', ...over });

test('a pin to an image-only provider is ignored on other work and kept on image-making', () => {
  const pin = { cardEngine: null, pin: AGY, pinSource: 'config' };
  for (const kind of ['code', 'splat', undefined]) {
    const pick = pickFor(stepWalk(kind), pin);
    assert.notEqual(pick.entry?.provider, 'antigravity', String(kind));
    assert.match(pick.reason, IMAGE_ONLY, String(kind));
  }
  assert.deepEqual(pickFor(stepWalk('image-making'), pin).entry, AGY);
});

test('an image-only card engine gives way to the walk on other work at any difficulty', () => {
  for (const kind of ['code', 'splat']) {
    const pick = pickFor(stepWalk(kind, { cardEngine: AGY }));
    assert.notEqual(pick.entry?.provider, 'antigravity', kind);
    assert.equal(pick.cardEngineSkipped.waits, false, kind);
    assert.match(pick.cardEngineSkipped.detail, IMAGE_ONLY, kind);
  }
});

test('a limit-switch target on an image-only provider is not kept on other work', () => {
  const picker = createAgentPicker({
    now: () => NOW,
    nextCard: () => card('code', { engine: undefined, difficulty: 'normal' }),
    walk: () => stepWalk('code'),
    pin: () => null,
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => ({ ...candidateOf(e), blocked: e.provider !== 'antigravity' }),
    limitTarget: () => AGY,
    ledger: () => {},
    reportPin: () => {}
  });
  assert.notEqual(picker.choose({ agentId: 'w1', isGod: false }).entry?.provider, 'antigravity');
});

test('the Boss walk carries no image-only limit for a pin', () => {
  assert.equal(walkFor('code', { isGod: true }).imageOnly, undefined);
});

test('a spawn that names an image-only engine for other work is refused or loses it', () => {
  const { imageOnlySpawn } = loadTs('src/main/engineChoice.ts');
  for (const kind of ['splat', 'code', undefined]) {
    assert.match(imageOnlySpawn('antigravity', undefined, kind, CFG).error, IMAGE_ONLY, String(kind));
    assert.match(imageOnlySpawn(undefined, ['agy'], kind, CFG).error, IMAGE_ONLY, String(kind));
    assert.deepEqual(imageOnlySpawn(undefined, ['agy', 'claude'], kind, CFG).engines, ['claude'], String(kind));
  }
  assert.deepEqual(imageOnlySpawn('antigravity', ['agy'], 'image-making', CFG), {});
  assert.deepEqual(imageOnlySpawn(undefined, ['claude'], 'splat', CFG), {});
  assert.match(indexSource(), /imageOnlySpawn\(/);
});
