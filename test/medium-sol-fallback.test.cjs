'use strict';
const { indexSource } = require('../test-support/main-source.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { engineFor } = loadTs('src/main/engineChoice.ts');
const { artWalkSettings, parseModelTiers, resolveAgentWalk, tierOfEntry, validateModelTiers } = loadTs('src/shared/modelTiers.ts');
const { parseReservations } = loadTs('src/shared/reservations.ts');
const { cardEngineEntry, entryLabel } = loadTs('src/shared/modelEntry.ts');

const NOW = Date.parse('2026-11-30T23:00:00Z');
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const LUNA = { provider: 'codex', model: 'gpt-6-luna' };
const FLASH = { provider: 'antigravity', model: 'gemini-3.8-flash-high' };
const TIERS = { top: [], strong: [OPUS, SOL], medium: [SONNET], light: [LUNA, FLASH] };
const NORMAL = { id: 'card', kind: 'code', difficulty: 'normal' };
const SPENT = { percent: 100, roomAtMs: NOW + 60_000 };

// Load the production walk wiring without starting Electron.
const mainPath = path.join(__dirname, '../src/main/index.ts');
const main = ts.createSourceFile(mainPath, indexSource(), ts.ScriptTarget.Latest, true);
const walkSource = main.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'agentWalk');
const walkJs = ts.transpileModule(walkSource.getText(main), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText;

function pick({
  card = NORMAL, isGod = false, tiers = TIERS, readings = { claude: SPENT },
  blocked = [], excluded = [], reservations = [], pin = null, now = NOW
} = {}) {
  const bindings = {
    readConfig: () => ({ modelTiers: tiers, reservations }),
    isLocalOnlyAgent: loadTs('src/main/localEngine.ts').isLocalOnlyAgent,
    artWalkSettings, cardEngineEntry, parseModelTiers, resolveAgentWalk, parseReservations,
    forCardOf: () => card,
    sessionCard: () => card ?? undefined,
    currentStep: loadTs('src/shared/cardSteps.ts').currentStep,
    noSonnetFor: () => undefined,
    exclusionFor: () => (e) => excluded.includes(e.model) ? 'cannot run on this worker' : null,
    localHealth: { usable: () => false }
  };
  const agentWalk = new Function(...Object.keys(bindings), `${walkJs}\nreturn agentWalk;`)(...Object.values(bindings));
  const ledger = [];
  const picker = createAgentPicker({
    now: () => now,
    nextCard: () => card,
    walk: (id, _step, picked) => agentWalk({ id, isGod, tier: 'medium' }, now, true, picked),
    pin: () => pin,
    usable: (_id, e) => !blocked.includes(e.model),
    readings: () => readings,
    candidateOf: (_id, e) => ({ engine: engineFor(e.provider, e.model), label: entryLabel(e) }),
    ledger: (row) => ledger.push(row),
    reportPin: () => {}
  });
  return { result: picker.choose({ agentId: isGod ? 'god' : 'worker', isGod }), ledger };
}

for (const [name, card] of [['normal card', NORMAL], ['no-card wake', null]]) {
  test(`${name}: spent Medium tries configured Sol before Luna`, () => {
    const { result, ledger } = pick({ card, tiers: { ...TIERS, light: [LUNA] } });
    assert.deepEqual(result.entry, SOL);
    assert.deepEqual(result.walk.walk.map(({ entry }) => entry), [SONNET, SOL, LUNA, OPUS]);
    assert.equal(ledger[0].pickedTier, 'strong');
    assert.equal(tierOfEntry(TIERS, result.entry), 'strong');
  });
}

test('an available Medium model wins even with more quota on Sol', () => {
  const { result } = pick({ readings: { claude: { percent: 30 }, codex: { percent: 2 } } });
  assert.deepEqual(result.entry, SONNET);
});

for (const [name, overrides] of [
  ['unavailable', { blocked: [SOL.model] }],
  ['excluded', { excluded: [SOL.model] }],
  ['reserved away', { reservations: [{ ...SOL, kinds: ['image-making'], until: '2027-01-01T00:00:00Z' }] }],
  ['absent', { tiers: { ...TIERS, strong: [{ provider: 'codex', model: 'gpt-6.2-astra' }] } }],
  ['capped', { tiers: { ...TIERS, strong: [OPUS, { ...SOL, maxPercent: 10 }] }, readings: { claude: SPENT, codex: { percent: 20 } } }]
]) {
  test(`Light still has its fallback when Sol is ${name}`, () => {
    assert.deepEqual(pick({ tiers: { ...TIERS, light: [LUNA] }, ...overrides }).result.entry, LUNA);
  });
}

test('a single spent Codex meter blocks both Sol and Luna', () => {
  const { result } = pick({ readings: { claude: SPENT, codex: SPENT } });
  assert.deepEqual(result.entry, FLASH);
});

test('a fully excluded native walk still widens to other Strong models when Sol is spent', () => {
  const { result } = pick({
    excluded: [SONNET.model, LUNA.model, FLASH.model],
    readings: { codex: SPENT }
  });
  assert.deepEqual(result.entry, OPUS);
});

test('a no-card worker reaches Sol even when every native Medium and Light model is spent', () => {
  const { result } = pick({ card: null, tiers: { ...TIERS, light: [{ provider: 'claude', model: 'claude-haiku-4-5' }] } });
  assert.deepEqual(result.entry, SOL);
  assert.equal(result.quotaBlocked, false);
});

test('the Boss configured for Medium still takes Light when Medium is spent', () => {
  const { result } = pick({ isGod: true, card: { ...NORMAL, difficulty: 'hard' }, tiers: { ...TIERS, light: [LUNA] } });
  assert.deepEqual(result.entry, LUNA);
});

test('easy work still starts in Light and hard work still starts in Strong', () => {
  assert.deepEqual(pick({ card: { ...NORMAL, difficulty: 'easy' }, tiers: { ...TIERS, light: [LUNA] } }).result.entry, LUNA);
  assert.deepEqual(pick({ card: { ...NORMAL, difficulty: 'hard' }, readings: {} }).result.entry, OPUS);
  assert.equal(pick({ card: { ...NORMAL, difficulty: 'hard' }, readings: { claude: SPENT, codex: SPENT } }).result.quotaBlocked, true);
});

test('a usable pin to Luna wins even when Sol can run', () => {
  const { result, ledger } = pick({ pin: { entry: LUNA, source: 'stored' } });
  assert.deepEqual(result.entry, LUNA);
  assert.equal(ledger[0].pinHonoured, true);
});

test('listing Sol in both Strong and Medium is valid', () => {
  assert.equal(validateModelTiers({ ...TIERS, medium: [SONNET, SOL] }).ok, true);
});

const HYDROGEN = { provider: 'antigravity', model: 'gemini-4-hydrogen-medium' };
const DEC_3_TIERS = {
  top: [{ provider: 'codex', model: 'gpt-6.2-astra' }, { provider: 'claude', model: 'claude-fable-5-2' }],
  strong: [OPUS, { provider: 'antigravity', model: 'gemini-4-neon-medium' }, SOL,
    { provider: 'antigravity', model: 'claude-opus-5-5-medium' },
    { provider: 'antigravity', model: 'claude-opus-5-5-high' }],
  medium: [SONNET, { provider: 'antigravity', model: 'claude-sonnet-5-5-medium' }, HYDROGEN],
  light: [{ provider: 'antigravity', model: 'gemini-4-hydrogen-low' }, LUNA]
};
const DAY_MS = 86_400_000;
// engine-ledger.jsonl agent-pick at 1796316090279 for grookey-muh33iy6.
// The ledger printed the projected Gemini lockout to one decimal day.
const DEC_3 = {
  now: 1796316090279,
  card: { ...NORMAL, id: 'camp-helper-provider-fallback', steps: [
    { title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }
  ] },
  tiers: DEC_3_TIERS,
  readings: {
    claude: { percent: 100 },
    'agy-claude': { percent: 100 },
    agy: { percent: 83.23, window: '7d', pace: 290, paceWindow: '7d', lockoutMs: 4.6 * DAY_MS },
    codex: { percent: 3, window: '7d', pace: 10, paceWindow: '7d', lockoutMs: 0 }
  }
};

test('Dec 3 Medium start picks the configured Strong Sol on measured headroom and logs why', () => {
  const { result, ledger: [row] } = pick(DEC_3);
  assert.deepEqual(result.entry, SOL);
  assert.equal(row.pickedTier, 'strong');
  assert.match(row.reason, /medium headroom/i);
  assert.match(row.reason, /gemini-4-hydrogen-medium 83% of 7d[^;]*lockout ~4\.6d/);
  assert.match(row.reason, /gpt-6\.2-sol 3% of 7d/);
});

const withReading = (engine, reading) => ({ readings: { ...DEC_3.readings, [engine]: reading } });
const withCap = (tier, model, maxPercent) => ({ tiers: {
  ...DEC_3_TIERS,
  [tier]: DEC_3_TIERS[tier].map((entry) => entry === model ? { ...entry, maxPercent } : entry)
} });

for (const [name, overrides, expected = HYDROGEN] of [
  ['Codex has no meter', withReading('codex', undefined)],
  ['Sol has reached its cap at 3%', withCap('strong', SOL, 3)],
  ['Sol is refused', { blocked: [SOL.model] }],
  ['Sol is excluded by placement', { excluded: [SOL.model] }],
  ['Sol is reserved away', { reservations: [{ ...SOL, kinds: ['image-making'], until: '2027-01-01T00:00:00Z' }] }],
  ['Codex has too little extra headroom', withReading('codex', { percent: 70, lockoutMs: 0 })],
  ['Codex projects a longer lockout', withReading('codex', { percent: 3, lockoutMs: 5 * DAY_MS })],
  ['Gemini usage is far below the cutoff', withReading('agy', { ...DEC_3.readings.agy, percent: 40 })],
  ['Gemini has no projected lockout', withReading('agy', { ...DEC_3.readings.agy, lockoutMs: 0 })],
  ['the native Medium entry has its own precedence cap', withCap('medium', HYDROGEN, 90), { ...HYDROGEN, maxPercent: 90 }],
  ['an explicit Medium pin is usable', { pin: { entry: HYDROGEN, source: 'stored' } }],
  ['the Boss uses Medium', { isGod: true }],
  ['an easy card starts on Light', { card: { ...NORMAL, difficulty: 'easy' } }, LUNA],
  ['a hard card starts on Strong', { card: { ...NORMAL, difficulty: 'hard' } }, SOL]
]) {
  test(`Dec 3 comparison rule stays off when ${name}`, () => {
    const { result, ledger: [row] } = pick({ ...DEC_3, ...overrides });
    assert.deepEqual(result.entry, expected);
    assert.doesNotMatch(row.reason, /medium headroom/i);
  });
}
