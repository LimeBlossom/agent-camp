'use strict';

process.env.TZ = 'America/Chicago';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const providerLimits = loadTs('src/main/providerLimits.ts');
const limitHold = loadTs('src/shared/limitHold.ts');

const {
  isLimitText,
  parseResetTime,
  hitUntil,
  spentUntil,
  noteExhaustion,
  isExhausted,
  applyExhaustion,
  UNKNOWN_RESET_MS,
  RESUME_GRACE_MS,
  isCapacityRestored,
  clearExhaustion,
  createCapacityRestoredEvent
} = providerLimits;

const {
  deliveryHeldByLimit,
  limitResumeText,
  canResumeLimitWait
} = limitHold;

// --- Control tests (baseline sanity tests that verify existing behavior) ---

test('control: UNKNOWN_RESET_MS defaults to 1 hour (60 minutes)', () => {
  assert.equal(UNKNOWN_RESET_MS, 60 * 60_000);
});

test('control: hitUntil falls back to atMs + UNKNOWN_RESET_MS when resetAtMs is undefined', () => {
  const atMs = 1_000_000;
  assert.equal(hitUntil({ atMs, message: 'You have hit your limit' }), atMs + UNKNOWN_RESET_MS);
});

test('control: deliveryHeldByLimit holds queued messages unless released manually', () => {
  const waits = { 'fuecoco': { provider: 'codex', resetAtMs: 2_000_000 } };
  assert.equal(deliveryHeldByLimit(waits, 'fuecoco', false), true);
  assert.equal(deliveryHeldByLimit(waits, 'fuecoco', undefined), true);
  assert.equal(deliveryHeldByLimit(waits, 'fuecoco', true), false);
  assert.equal(deliveryHeldByLimit(waits, 'pikachu', false), false);
});

test('control: spentUntil returns undefined when all windows are under 100%', () => {
  const nowMs = 1_000_000;
  const windows = [{ percent: 45, resetsAtMs: nowMs + 10_000 }, { percent: 12, resetsAtMs: nowMs + 50_000 }];
  assert.equal(spentUntil(windows, nowMs), undefined);
});

// --- Intentional failing tests: Codex capacity restored contract ---

test('codex: capacity restored when previously exhausted window drops under 100% AND ordinaryUsageAllowed is true', () => {
  assert.equal(typeof isCapacityRestored, 'function', 'isCapacityRestored should be exported by providerLimits.ts');
  const nowMs = 1_700_000_000_000;
  const windows = [
    { percent: 28, resetsAtMs: nowMs + 3_600_000, lengthMs: 300 * 60_000 },
    { percent: 4, resetsAtMs: nowMs + 86_400_000, lengthMs: 10080 * 60_000 }
  ];
  const restored = isCapacityRestored('codex', windows, {
    ordinaryUsageAllowed: true,
    wasExhausted: true
  });
  assert.equal(restored, true);
});

test('codex: capacity restored is rejected when ordinaryUsageAllowed is false despite window under 100%', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  const windows = [{ percent: 20, resetsAtMs: nowMs + 3_600_000 }];
  const restored = isCapacityRestored('codex', windows, {
    ordinaryUsageAllowed: false,
    wasExhausted: true
  });
  assert.equal(restored, false, 'ordinaryUsageAllowed=false must block capacity restored');
});

test('codex: capacity restored is rejected when ordinaryUsageAllowed is undefined (unknown)', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  const windows = [{ percent: 20, resetsAtMs: nowMs + 3_600_000 }];
  const restored = isCapacityRestored('codex', windows, {
    ordinaryUsageAllowed: undefined,
    wasExhausted: true
  });
  assert.equal(restored, false, 'an unknown value never counts as restored');
});

test('codex: capacity restored is rejected when any window is still at 100% even if ordinaryUsageAllowed is true', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  const windows = [
    { percent: 100, resetsAtMs: nowMs + 3_600_000 },
    { percent: 20, resetsAtMs: nowMs + 86_400_000 }
  ];
  const restored = isCapacityRestored('codex', windows, {
    ordinaryUsageAllowed: true,
    wasExhausted: true
  });
  assert.equal(restored, false, 'window at 100% is still spent');
});

test('codex: capacity restored is rejected when windows are missing or empty', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  assert.equal(isCapacityRestored('codex', [], { ordinaryUsageAllowed: true, wasExhausted: true }), false);
  assert.equal(isCapacityRestored('codex', undefined, { ordinaryUsageAllowed: true, wasExhausted: true }), false);
  assert.equal(isCapacityRestored('codex', [undefined], { ordinaryUsageAllowed: true, wasExhausted: true }), false);
});

// --- Intentional failing tests: Claude capacity restored contract ---

test('claude: capacity restored when previously exhausted window drops under 100%', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  const windows = [
    { percent: 45, resetsAtMs: nowMs + 1_800_000 },
    { percent: 60, resetsAtMs: nowMs + 86_400_000 }
  ];
  const restored = isCapacityRestored('claude', windows, { wasExhausted: true });
  assert.equal(restored, true);
});

test('claude: capacity restored is rejected when any window is still at 100%', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  const windows = [
    { percent: 100, resetsAtMs: nowMs + 1_800_000 },
    { percent: 40, resetsAtMs: nowMs + 86_400_000 }
  ];
  assert.equal(isCapacityRestored('claude', windows, { wasExhausted: true }), false);
});

test('claude: capacity restored is rejected when windows are unknown or empty', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  assert.equal(isCapacityRestored('claude', [], { wasExhausted: true }), false);
  assert.equal(isCapacityRestored('claude', undefined, { wasExhausted: true }), false);
});

// --- Intentional failing tests: Antigravity (agy, agy-claude) capacity restored ---

test('agy: capacity restored when pool shows remaining quota > 0% (percent under 100%)', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  const windows = [
    { percent: 12, resetsAtMs: nowMs + 1_200_000, lengthMs: 5 * 3_600_000 },
    { percent: 14, resetsAtMs: nowMs + 72 * 3_600_000, lengthMs: 7 * 86_400_000 }
  ];
  assert.equal(isCapacityRestored('agy-claude', windows, { wasExhausted: true }), true);
});

test('agy: capacity restored is rejected when pool is at 0% remaining (100% used)', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  const windows = [
    { percent: 100, resetsAtMs: nowMs + 4 * 3_600_000, lengthMs: 5 * 3_600_000 },
    { percent: 39, resetsAtMs: nowMs + 158 * 3_600_000, lengthMs: 7 * 86_400_000 }
  ];
  assert.equal(isCapacityRestored('agy-claude', windows, { wasExhausted: true }), false);
});

test('agy: capacity restored is rejected when pool data is missing or empty', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  assert.equal(isCapacityRestored('agy', [], { wasExhausted: true }), false);
  assert.equal(isCapacityRestored('agy-claude', undefined, { wasExhausted: true }), false);
});

// --- Intentional failing tests: Reset time edge cases & guardrails ---

test('guardrail: a passed reset time alone is NOT proof of restoration', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const nowMs = 1_700_000_000_000;
  // Window whose reset time is in the past, but window still indicates 100% spent
  const windowsStillSpent = [{ percent: 100, resetsAtMs: nowMs - 60_000 }];
  assert.equal(isCapacityRestored('codex', windowsStillSpent, { ordinaryUsageAllowed: true, wasExhausted: true }), false);

  // Window whose reset time is in the past, but provider confirmation is missing/false
  const windowsFree = [{ percent: 0, resetsAtMs: nowMs - 60_000 }];
  assert.equal(isCapacityRestored('codex', windowsFree, { ordinaryUsageAllowed: false, wasExhausted: true }), false);
  assert.equal(isCapacityRestored('codex', windowsFree, { ordinaryUsageAllowed: undefined, wasExhausted: true }), false);

  // Stated reset time passed, but agy pool stayed out past reset (e.g. board entry Charmander stall)
  const agyStillZero = [{ percent: 100, resetsAtMs: nowMs - 5000 }];
  assert.equal(isCapacityRestored('agy-claude', agyStillZero, { wasExhausted: true }), false);
});

test('early reset: restoration fires before UNKNOWN_RESET_MS (1h) expires when capacity returns', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const hitMs = 1_700_000_000_000;
  const nowMs = hitMs + 10 * 60_000; // Only 10 mins passed, 50 mins left on UNKNOWN_RESET_MS
  const windows = [{ percent: 30, resetsAtMs: hitMs + 3_600_000 }];
  const restored = isCapacityRestored('codex', windows, {
    ordinaryUsageAllowed: true,
    wasExhausted: true
  });
  assert.equal(restored, true, 'capacity returned early within unknown reset window');
});

test('early reset: restoration fires before guessed reset time expires when capacity returns', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const hitMs = 1_700_000_000_000;
  const guessedResetMs = hitMs + 5 * 3_600_000;
  const nowMs = hitMs + 1 * 3_600_000; // 4 hours left before guessed reset
  const windows = [{ percent: 50, resetsAtMs: guessedResetMs }];
  const restored = isCapacityRestored('claude', windows, { wasExhausted: true });
  assert.equal(restored, true, 'capacity returned early before guessed reset time');
});

test('guardrail: engine was not exhausted (wasExhausted=false) does not trigger capacity restored', () => {
  assert.equal(typeof isCapacityRestored, 'function');
  const windows = [{ percent: 20 }];
  const restored = isCapacityRestored('codex', windows, { ordinaryUsageAllowed: true, wasExhausted: false });
  assert.equal(restored, false, 'an engine that was not exhausted cannot restore capacity');
});

// --- Intentional failing tests: clearExhaustion contract ---

test('clearExhaustion: removes engine from ExhaustionMap and returns true if present', () => {
  assert.equal(typeof clearExhaustion, 'function', 'clearExhaustion should be exported by providerLimits.ts');
  const nowMs = 1_000_000;
  const map = {};
  noteExhaustion(map, 'codex', nowMs + 3_600_000, 'refusal', nowMs);
  assert.equal(isExhausted(map, 'codex', nowMs), true);

  const cleared = clearExhaustion(map, 'codex');
  assert.equal(cleared, true);
  assert.equal(isExhausted(map, 'codex', nowMs), false);
  assert.equal(map.codex, undefined);
});

test('clearExhaustion: returns false when engine was not in map', () => {
  assert.equal(typeof clearExhaustion, 'function');
  const map = {};
  assert.equal(clearExhaustion(map, 'claude'), false);
});

test('clearExhaustion: applyExhaustion reflects cleared engine immediately without forcing 100%', () => {
  assert.equal(typeof clearExhaustion, 'function');
  const nowMs = 1_000_000;
  const map = {};
  noteExhaustion(map, 'codex', nowMs + 3_600_000, 'refusal', nowMs);
  clearExhaustion(map, 'codex');

  const readings = applyExhaustion({ codex: { percent: 25 } }, map, nowMs);
  assert.deepEqual(readings.codex, { percent: 25 }, 'cleared exhaustion does not force 100%');
});

// --- Intentional failing tests: Limit hold resume bypass (limitHold.ts) ---

test('limitHold: canResumeLimitWait returns true immediately on capacityRestored=true while nowMs < resetAtMs', () => {
  assert.equal(typeof canResumeLimitWait, 'function', 'canResumeLimitWait should be exported by limitHold.ts');
  const nowMs = 1_000_000;
  const wait = { provider: 'codex', resetAtMs: nowMs + 3_600_000 };
  const canResume = canResumeLimitWait(wait, {
    capacityRestored: true,
    nowMs
  });
  assert.equal(canResume, true, 'capacityRestored=true bypasses the resetAtMs hold timer');
});

test('limitHold: canResumeLimitWait returns true immediately on capacityRestored=true while nowMs < resumeAtMs', () => {
  assert.equal(typeof canResumeLimitWait, 'function');
  const nowMs = 1_000_000;
  const wait = { provider: 'claude', resetAtMs: nowMs + 5000, resumeAtMs: nowMs + 65_000 };
  const canResume = canResumeLimitWait(wait, {
    capacityRestored: true,
    nowMs,
    resumeAtMs: wait.resumeAtMs
  });
  assert.equal(canResume, true, 'capacityRestored=true bypasses resumeAtMs grace timer');
});

test('limitHold: canResumeLimitWait returns false when capacityRestored is false even if nowMs >= resetAtMs', () => {
  assert.equal(typeof canResumeLimitWait, 'function');
  const nowMs = 1_000_000;
  const wait = { provider: 'codex', resetAtMs: nowMs - 5000 };
  const canResume = canResumeLimitWait(wait, {
    capacityRestored: false,
    nowMs
  });
  assert.equal(canResume, false, 'passed reset time alone without capacity restoration must not resume');
});

test('limitHold: canResumeLimitWait returns false when capacityRestored is undefined (unknown)', () => {
  assert.equal(typeof canResumeLimitWait, 'function');
  const nowMs = 1_000_000;
  const wait = { provider: 'codex', resetAtMs: nowMs - 5000 };
  const canResume = canResumeLimitWait(wait, {
    capacityRestored: undefined,
    nowMs
  });
  assert.equal(canResume, false, 'unknown capacity state must not resume');
});

// --- Intentional failing tests: Resume prompt text & capacity-restored event structure ---

test('limitResumeText: supports capacity-restored notification format', () => {
  const resetText = limitResumeText('codex');
  assert.match(resetText, /usage limit has reset/);

  const restoredText = limitResumeText('codex', 'capacity-restored');
  assert.match(restoredText, /capacity has been restored|capacity is restored|usage limit has reset/);
});

test('event structure: createCapacityRestoredEvent formats valid telemetry/log record', () => {
  assert.equal(typeof createCapacityRestoredEvent, 'function', 'createCapacityRestoredEvent should be exported by providerLimits.ts');
  const atMs = 1_700_000_000_000;
  const evt = createCapacityRestoredEvent('codex', atMs, {
    ordinaryUsageAllowed: true,
    wokenAgents: ['fuecoco-mvnvoaig', 'charmander-mv1d931e']
  });
  assert.equal(evt.kind, 'capacity-restored');
  assert.equal(evt.engine, 'codex');
  assert.equal(evt.atMs, atMs);
  assert.equal(evt.ordinaryUsageAllowed, true);
  assert.deepEqual(evt.wokenAgents, ['fuecoco-mvnvoaig', 'charmander-mv1d931e']);
});

// --- Boss QA gap tests: non-finite percent, freshness proof, and actual limitBeat wiring ---

test('guardrail: isCapacityRestored rejects non-finite percent (NaN, Infinity) while retaining legitimate optional windows', () => {
  assert.equal(isCapacityRestored('codex', [{ percent: NaN }], { ordinaryUsageAllowed: true, wasExhausted: true }), false);
  assert.equal(isCapacityRestored('claude', [{ percent: Infinity }], { wasExhausted: true }), false);
  assert.equal(isCapacityRestored('claude', [{ percent: -Infinity }], { wasExhausted: true }), false);
  assert.equal(isCapacityRestored('claude', [{ percent: 25 }, { percent: NaN }], { wasExhausted: true }), false);
  assert.equal(isCapacityRestored('claude', [undefined, { percent: 25 }], { wasExhausted: true }), true);
  assert.equal(isCapacityRestored('agy-claude', [undefined, { percent: 14 }], { wasExhausted: true }), true);
});

test('freshness: isCapacityRestored requires sample newer than exhaustion/refusal and rejects stale or unknown samples', () => {
  const exhaustedAtMs = 1_700_000_050_000;
  const windows = [{ percent: 22, resetsAtMs: exhaustedAtMs + 3_600_000 }];

  // Pre-refusal sample (older than exhaustion) must be rejected
  assert.equal(
    isCapacityRestored('codex', windows, { ordinaryUsageAllowed: true, wasExhausted: true, exhaustedAtMs, sampleAtMs: exhaustedAtMs - 10_000 }),
    false
  );
  // Sample at exact same ms as exhaustion must be rejected (must be strictly newer)
  assert.equal(
    isCapacityRestored('claude', windows, { wasExhausted: true, exhaustedAtMs, sampleAtMs: exhaustedAtMs }),
    false
  );
  // Unknown sample timestamp must be rejected when freshness against exhaustion is checked
  assert.equal(
    isCapacityRestored('claude', windows, { wasExhausted: true, exhaustedAtMs, sampleAtMs: undefined }),
    false
  );
  assert.equal(
    isCapacityRestored('claude', windows, { wasExhausted: true, exhaustedAtMs }),
    false
  );
  // Window carrying pre-refusal sampleAtMs must be rejected
  assert.equal(
    isCapacityRestored('codex', [{ percent: 22, sampleAtMs: exhaustedAtMs - 5_000 }], {
      ordinaryUsageAllowed: true,
      wasExhausted: true,
      exhaustedAtMs
    }),
    false
  );
  // Newer sample after exhaustion is accepted
  assert.equal(
    isCapacityRestored('codex', [{ percent: 22, sampleAtMs: exhaustedAtMs + 5_000 }], {
      ordinaryUsageAllowed: true,
      wasExhausted: true,
      exhaustedAtMs
    }),
    true
  );
});

function createLimitBeatHarness(overrides = {}) {
  const ts = require('typescript');
  const engineChoice = loadTs('src/main/engineChoice.ts');
  const agyQuotaParse = loadTs('src/main/agyQuotaParse.ts');
  const tierPick = loadTs('src/main/tierPick.ts');
  const quotaWatch = loadTs('src/main/quotaWatch.ts');
  const { noProgressPendingWork, campHeldCardIds } = quotaWatch;
  const source = indexSource();
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const fnNames = ['engineWindows', 'exhaustedEngines', 'engineReadings', 'refusedEntry', 'currentForNotice', 'candidateFor', 'pinUsable', 'engineSetOnCard', 'dormantCardEngine', 'holdDormantCardEngine', 'holdDormantHardStep', 'stallWorkOf', 'limitBeat'];
  const bodies = fnNames.map((name) => {
    const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
    assert.ok(node, `production function ${name} exists in src/main/index.ts`);
    return node.getText(ast);
  }).join('\n');

  let now = overrides.now ?? 1_700_000_060_000;
  let claudeSample = overrides.claudeSample ?? null;
  let codexSample = overrides.codexSample ?? null;
  let agySample = overrides.agySample ?? null;
  let closingActive = overrides.closingActive ?? false;
  const agentHits = new Map(Object.entries(overrides.agentHits ?? {}));
  const logged = [];
  const mailed = [];

  const limitHits = new Map();
  const previouslyExhausted = new Map();
  // Support both Set (old) and Map (new) in case unpatched code calls .add/.has
  if (typeof previouslyExhausted.add !== 'function') {
    previouslyExhausted.add = (k) => previouslyExhausted.set(k, now);
  }
  const restoredAt = new Map();
  const ipcSent = [];
  // Wired as in production: every change publishes the renderer's view.
  const limitWaits = new (loadTs('src/main/limitWaitTable.ts').LimitWaitTable)((waits) => ipcSent.push({ channel: 'hive:limitWaits', payload: waits }));
  const pendingSwitches = new Map();
  const checkpointRestarts = new Map();
  const switcherCalls = [];
  const ptyToAgent = new Map(overrides.roster?.dormant.length ? [] : [['pty-fuecoco', 'fuecoco']]);
  const liveSessions = new Map([['fuecoco', { atMs: 1_700_000_000_000, provider: 'codex', cwd: '/tmp' }]]);
  const liveWorkers = new Set();

  class MockDate extends Date {
    static now() { return now; }
  }

  const bindings = {
    Date: MockDate,
    AGY_POOL: { agy: 'gem', 'agy-claude': 'claude' },
    FIVE_HOURS_MS: engineChoice.FIVE_HOURS_MS,
    SEVEN_DAYS_MS: engineChoice.SEVEN_DAYS_MS,
    readEngine: engineChoice.readEngine,
    engineFor: engineChoice.engineFor,
    limitSwitchPick: engineChoice.limitSwitchPick,
    getEngineThresholds: engineChoice.getEngineThresholds,
    agyPoolWindows: agyQuotaParse.agyPoolWindows,
    hitUntil: providerLimits.hitUntil,
    spentUntil: providerLimits.spentUntil,
    noteExhaustion: providerLimits.noteExhaustion,
    isExhausted: providerLimits.isExhausted,
    applyExhaustion: providerLimits.applyExhaustion,
    limitDecision: providerLimits.limitDecision,
    isCapacityRestored: providerLimits.isCapacityRestored,
    createCapacityRestoredEvent: providerLimits.createCapacityRestoredEvent,
    RESUME_GRACE_MS: providerLimits.RESUME_GRACE_MS,
    UNKNOWN_RESET_MS: providerLimits.UNKNOWN_RESET_MS,
    canResumeLimitWait: limitHold.canResumeLimitWait,
    limitResumeText: limitHold.limitResumeText,
    restoredNoticeDue: limitHold.restoredNoticeDue,
    readClaudeLimits: () => claudeSample,
    readCodexLimits: () => codexSample,
    readAgyQuota: () => agySample,
    limitHits,
    previouslyExhausted,
    restoredAt,
    limitWaits,
    agentSdkScheduler: { isRunning: () => false },
    pendingSwitches,
    ptyToAgent,
    liveSessions,
    liveWorkers,
    ensureRefusalsLoaded: () => {},
    refreshAgyRefusals: () => {},
    agyTrustWatch: overrides.agyTrustWatch ?? { isFailed: () => false, failure: () => undefined },
    agyRefusals: {
      active: () => undefined,
      forAgent: () => undefined,
      activeRecords: () => [],
      pendingNotices: () => [],
      markNotified: () => {}
    },
    agentLimitHitAsync: async (id) => agentHits.get(id) ?? null,
    liveModelOf: () => 'gpt-5',
    hive: {
      registry: () => ({ godId: 'god', agents: { fuecoco: { name: 'Fuecoco', provider: 'codex' } } }),
      tasks: () => ({ tasks: [{ id: 'card-1', assignee: 'fuecoco', status: 'doing' }] }),
      inbox: () => [],
      wakingInbox: () => [], heldOff: () => false, heldOffCards: () => [], heldOffId: () => false,
      appendLog: (evt) => logged.push(evt),
      root: () => null,
      send: (m) => mailed.push(m),
      ownWorkReason: () => 'doing-card'
    },
    tasksOf: (t) => t.tasks ?? [],
    closingTime: { isActive: () => closingActive },
    turnsHeld: () => false,
    ptyForAgent: (id) => ptyToAgent.get('pty-fuecoco') === id ? 'pty-fuecoco' : null,
    ptyManager: { lastOutputAt: overrides.lastOutputAt ?? (() => 0) },
    WORKER_WAKE_IDLE_MS: 1000,
    SWITCH_REPROPOSE_MS: 60_000,
    liveWebContents: () => ({ send: (channel, payload) => ipcSent.push({ channel, payload }) }),
    limitRosterAgents: () => overrides.roster ?? ({
      live: [{
        id: 'fuecoco',
        name: 'Fuecoco',
        isGod: false,
        pinned: false,
        current: { provider: 'codex', model: 'gpt-5' },
        tier: 'medium',
        walk: [{ provider: 'codex', model: 'gpt-5' }]
      }],
      dormant: []
    }),
    agentWalk: overrides.agentWalk ?? ((a) => ({ tiers: [a.tier], walk: a.walk.map((entry) => ({ entry, tier: a.tier })), excluded: [], notes: [] })),
    pickByTier: tierPick.pickByTier,
    walkGroupOf: tierPick.walkGroupOf,
    pickAgentEntry: tierPick.pickAgentEntry,
    hardStepEntry: tierPick.hardStepEntry,
    isLocalModel: loadTs('src/main/localEngine.ts').isLocalModel,
    HARD_MODEL_WAIT: loadTs('src/shared/modelTiers.ts').HARD_MODEL_WAIT,
    CARD_ENGINE_WAIT: loadTs('src/shared/modelTiers.ts').CARD_ENGINE_WAIT,
    cardEngineSkip: tierPick.cardEngineSkip,
    parseModelEntry: loadTs('src/shared/modelEntry.ts').parseModelEntry,
    isGodAgent: () => false,
    creditsOnlyEntry: () => (overrides.creditsOnly ? CARD_SONNET : null),
    isAgentSdkAgent: () => !!overrides.sdk,
    sessionCard: () => (overrides.cardEngine ? { id: 'card-1', engine: overrides.cardEngine } : undefined),
    exclusionFor: () => () => null,
    localDown: () => false,
    walkMayFallToClaude: loadTs('src/shared/modelTiers.ts').walkMayFallToClaude,
    entryLabel: (e) => `${e.provider}/${e.model ?? 'default'}`,
    writeHandoff: async () => {},
    limitLockNotices: new providerLimits.LimitLockNotices(() => false, () => {}),
    codexResetCreditNotices: { check: () => {} },
    reservationExpiryNotices: { check: () => {} },
    parseReservations: () => [],
    offTranscriptUsage: () => undefined,
    readClaudeResetGrants: () => undefined,
    claudeResetGrantNotices: { check: () => {} },
    readConfig: () => ({ localOnlyAgents: overrides.localOnlyAgents }),
    isLocalOnlyAgent: loadTs('src/main/localEngine.ts').isLocalOnlyAgent,
    cardDifficulty: () => null,
    isCreditsOnly: loadTs('src/main/creditsOnly.ts').isCreditsOnly,
    noticeKey: () => 'k',
    existsSync: () => false,
    join: (...parts) => parts.join('/'),
    noProgressWatch: overrides.silent ? new quotaWatch.NoProgressWatch() : { check: () => false },
    // What a fired stall reads and does: the reason, the quota flag, the rung row and the mail.
    startupHasUsage: quotaWatch.startupHasUsage,
    noProgressReasonFor: quotaWatch.noProgressReasonFor,
    noProgressQuotaBlocked: quotaWatch.noProgressQuotaBlocked,
    noProgressMail: quotaWatch.noProgressMail,
    CODEX_TRUST_STALL_REASON: quotaWatch.CODEX_TRUST_STALL_REASON,
    quotaBlockedFor: (id) => limitWaits.has(id),
    agentSdkScheduler: { isRunning: () => false, lastWakeFailure: () => undefined, givenUp: () => undefined },
    sdkWakeActivity: () => ({ running: false, lastStreamAt: null }),
    SDK_WAKE_STALL_MS: quotaWatch.NO_PROGRESS_MS,
    logStallRung: (agentId, rung, extra) => logged.push({ kind: 'stall-ladder', agentId, rung, ...extra }),
    runStallLadderBeat: loadTs('src/main/stallLadder.ts').runStallLadderBeat,
    createStallActs: loadTs('src/main/stallLadder.ts').createStallActs,
    stallNudgeHandler: { nudge: async () => 'skipped' },
    restartStalled: () => {},
    releaseStalled: () => {},
    stallLadder: new (loadTs('src/main/stallLadder.ts').StallLadder)({ rungMs: 10 * 60_000 }),
    idleStallNudged: new Map(),
    ladderNudges: new Map(),
    quietWaitTold: new Map(),
    quietHolds: new Map(),
    quietHoldStep: loadTs('src/main/stallLadder.ts').quietHoldStep,
    runQuietBeat: loadTs('src/main/stallLadder.ts').runQuietBeat,
    quietHoldEscalated: loadTs('src/main/stallLadder.ts').quietHoldEscalated,
    sweepQuietHolds: loadTs('src/main/stallLadder.ts').sweepQuietHolds,
    readQuietHolds: () => new Map(),
    writeQuietHolds: () => {},
    QUIET_HOLDS_FILE: 'quiet-holds.json',
    quietHeldBody: loadTs('src/main/stallLadder.ts').quietHeldBody,
    cardSetKey: loadTs('src/main/todoNudge.ts').cardSetKey,
    answeredWithoutWork: loadTs('src/main/stallLadder.ts').answeredWithoutWork,
    agentAtRest: () => false,
    IDLE_NO_PROGRESS_MS: 2 * 60_000,
    unstartedTodoCardIds: loadTs('src/main/stallLadder.ts').unstartedTodoCardIds,
    stallGate: loadTs('src/main/stallLadder.ts').stallGate,
    stallWorkFor: loadTs('src/main/stallWork.ts').stallWorkFor,
    StallSkipLog: loadTs('src/main/stallWork.ts').StallSkipLog,
    noProgressPendingWork,
    campHeldCardIds,
    ladderPendingAfterHold: loadTs('src/main/stuckEscalation.ts').ladderPendingAfterHold,
    stuckEscalator: { holds: () => false, sweepMoved: () => {} },
    ladderWorkForSession: loadTs('src/main/stallLadder.ts').ladderWorkForSession,
    todoNudger: { nudgeCards: (_id, cards) => [...cards], quietMs: () => null },
    openCards: loadTs('src/main/todoNudge.ts').openCards,
    unityBroker: { waitingCardIds: () => new Set() },
    telemetry: { snapshot: () => ({ usage: [] }) },
    agyUsageSample: () => undefined,
    lastWorkAt: () => (overrides.silent ? 0 : now),
    modelActivityAt: () => (overrides.silent ? 0 : now),
    claudeFallbackFor: () => overrides.fallback ?? [],
    sameEntry: loadTs('src/shared/modelEntry.ts').sameEntry,
    resolveLiveLimitStep: loadTs('src/main/limitWaitTable.ts').resolveLiveLimitStep,
    limitHeld: (id) => limitWaits.has(id) || pendingSwitches.has(id),
    switchingHeld: (id) => pendingSwitches.has(id),
    failedLimitSwitchPtys: new Set(),
    switchHoldClock: new (loadTs('src/main/quotaWatch.ts').SwitchHoldClock)(),
    checkpointRestarts,
    modelSwitcher: { completed: (id) => switcherCalls.push(['completed', id]), failed: (id) => switcherCalls.push(['failed', id]) },
    clearCheckpointRestart: (id) => { checkpointRestarts.delete(id); },
    // Card 2410: engine holds read by candidateFor; the first-turn check runs at the top-level, outside these cases.
    engineOutages: new (loadTs('src/main/engineOutage.ts').EngineOutages)({ log: () => {} }),
    checkFirstTurns: () => {},
    console: { log: () => {}, error: () => {}, warn: () => {} }
  };

  const compiled = ts.transpileModule(bodies, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText;
  const fns = new Function(...Object.keys(bindings), `${compiled}\nreturn { ${fnNames.join(',')} };`)(...Object.values(bindings));

  return {
    ...fns,
    limitHits,
    previouslyExhausted,
    restoredAt,
    limitWaits,
    pendingSwitches,
    checkpointRestarts,
    switcherCalls,
    logged,
    mailed,
    ipcSent,
    setNow: (ms) => { now = ms; },
    setCodexSample: (s) => { codexSample = s; },
    setClaudeSample: (s) => { claudeSample = s; },
    setAgySample: (s) => { agySample = s; },
    setAgentHit: (id, h) => { if (h) agentHits.set(id, h); else agentHits.delete(id); },
    setClosingActive: (active) => { closingActive = active; }
  };
}

test('live limit beat holds hard work through repeated spent samples and releases it when Sol returns', async () => {
  const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
  const sol = { provider: 'codex', model: 'gpt-6.2-sol' };
  const sonnet = { provider: 'claude', model: 'claude-sonnet-5-6' };
  const now = 1_700_000_060_000;
  const h = createLimitBeatHarness({
    now,
    codexSample: {
      updatedAt: now,
      fiveHour: { percent: 100, windowMinutes: 300, resetsAt: (now + 3_600_000) / 1000 },
      ordinaryUsageAllowed: false
    },
    roster: {
      live: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: false, current: sol, tier: 'strong' }],
      dormant: []
    },
    agentWalk: () => resolveAgentWalk({
      tiers: { top: [], strong: [sol], medium: [], light: [] },
      agentTier: 'strong', difficulty: 'hard', kind: 'code', nowMs: now
    }),
    fallback: [sonnet]
  });
  await h.limitBeat();
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitSwitchDue'), false);
  assert.equal(h.limitWaits.has('fuecoco'), true);
  const heldUpdates = h.ipcSent.filter((m) => m.channel === 'hive:limitWaits').length;
  h.setNow(now + 10_000);
  await h.limitBeat();
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitSwitchDue'), false);
  assert.equal(h.ipcSent.filter((m) => m.channel === 'hive:limitWaits').length, heldUpdates);

  h.setNow(now + 20_000);
  h.setCodexSample({
    updatedAt: now + 20_000,
    fiveHour: { percent: 12, windowMinutes: 300, resetsAt: (now + 3_600_000) / 1000 },
    ordinaryUsageAllowed: true
  });
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), false);
});

test('dormant hard work publishes one hold with an empty walk and releases it when an eligible model appears', async () => {
  const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
  const sol = { provider: 'codex', model: 'gpt-6.2-sol' };
  const sonnet = { provider: 'claude', model: 'claude-sonnet-5-6' };
  const now = 1_700_000_060_000;
  let strong = [];
  const h = createLimitBeatHarness({
    now,
    roster: {
      live: [],
      dormant: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: false, current: sonnet, tier: 'medium' }]
    },
    agentWalk: () => resolveAgentWalk({
      tiers: { top: [], strong, medium: [sonnet], light: [] },
      agentTier: 'medium', difficulty: 'hard', kind: 'code', nowMs: now
    }),
    fallback: [sonnet]
  });
  const views = () => h.ipcSent.filter((m) => m.channel === 'hive:limitWaits').map((m) => m.payload);
  await h.limitBeat();
  h.setNow(now + 10_000);
  await h.limitBeat();
  assert.equal(views().length, 1);
  assert.match(views()[0].fuecoco.reason, /eligible strong or top model/);

  strong = [sol];
  h.setNow(now + 20_000);
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), false);
  assert.deepEqual(views().at(-1), {});
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitResume' || m.channel === 'hive:limitSwitchDue'), false);
});

const CARD_SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const CARD_SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const codexAt = (updatedAt, percent) => ({
  updatedAt,
  fiveHour: { percent, windowMinutes: 300, resetsAt: (updatedAt + 3_600_000) / 1000 },
  ordinaryUsageAllowed: percent < 100
});

for (const [who, creditsOnly, held] of [['assistant', false, true], ['credits-only worker', true, false]]) {
  test(`a pinned dormant ${who} ${held ? 'keeps' : 'does not take'} the hold for the engine set on its card`, async () => {
    const now = 1_700_000_060_000;
    const h = createLimitBeatHarness({
      now,
      codexSample: codexAt(now, 100),
      cardEngine: 'codex/gpt-6.2-sol',
      creditsOnly,
      roster: {
        live: [],
        dormant: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: true, current: CARD_SONNET, tier: 'medium', walk: [CARD_SONNET] }]
      }
    });
    h.limitWaits.set('fuecoco', { provider: 'codex', refused: false, reason: 'Waiting for the engine set on its card' });
    await h.limitBeat();
    await h.limitBeat();
    assert.equal(h.limitWaits.has('fuecoco'), held);
  });
}

test('a dormant worker holds for the engine set on its card and is released when that engine is back', async () => {
  const now = 1_700_000_060_000;
  const h = createLimitBeatHarness({
    now,
    codexSample: codexAt(now, 100),
    cardEngine: 'codex/gpt-6.2-sol',
    roster: {
      live: [],
      dormant: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: false, current: CARD_SONNET, tier: 'medium', walk: [CARD_SONNET] }]
    }
  });
  await h.limitBeat();
  assert.equal(h.limitWaits.get('fuecoco')?.reason, 'Waiting for the engine set on its card', 'Sonnet has room but is not the set engine');

  h.setNow(now + 20_000);
  h.setCodexSample(codexAt(now + 20_000, 12));
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), false, 'the set engine has room: the worker may start');
});

test('a dormant SDK worker takes no hold for the engine set on its card, so its other card is still delivered', async () => {
  const now = 1_700_000_060_000;
  const h = createLimitBeatHarness({
    now,
    sdk: true,
    cardEngine: 'codex/gpt-6.2-sol',
    codexSample: codexAt(now, 100),
    claudeSample: { ts: now, rateLimit: { fiveHour: { usedPct: 10, resetsAt: (now + 3_600_000) / 1000 } } },
    roster: { live: [], dormant: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: false, current: CARD_SONNET, tier: 'medium', walk: [CARD_SONNET] }] }
  });
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), false);
  const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
  const cards = [
    { id: 'card-1', assignee: 'fuecoco', status: 'todo', engine: 'codex/gpt-6.2-sol' },
    { id: 'card-2', assignee: 'fuecoco', status: 'todo' }
  ];
  const wakes = [];
  await new AgentSdkScheduler({
    enrolled: () => ['fuecoco'], cwdOf: () => '/wt', tasks: () => cards, inbox: () => [], prompt: () => 'p', now: () => now,
    held: (id) => h.limitWaits.has(id), engineWait: (_id, card) => !!card?.engine, stateVersion: () => 'v',
    modelOf: () => 'claude-sonnet-5-6', pane: () => {}, log: () => {}, onRefused: () => {},
    wake: async (req) => { wakes.push(req.cardId); return { ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false }; }
  }).tick();
  assert.deepEqual(wakes, ['card-2']);
});

test('a live worker on the engine set on its card waits at the limit instead of switching', async () => {
  const now = 1_700_000_060_000;
  const roster = {
    live: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: false, current: CARD_SOL, tier: 'medium', walk: [CARD_SOL, CARD_SONNET] }],
    dormant: []
  };
  const run = async (cardEngine) => {
    const claudeSample = { updatedAt: now, fiveHour: { percent: 10, resetsAt: (now + 3_600_000) / 1000 } };
    const h = createLimitBeatHarness({ now, codexSample: codexAt(now, 100), claudeSample, roster, cardEngine });
    await h.limitBeat();
    return h;
  };
  const held = await run('codex/gpt-6.2-sol');
  assert.equal(held.pendingSwitches.has('fuecoco'), false);
  assert.equal(held.limitWaits.has('fuecoco'), true);
  const free = await run(undefined);
  assert.equal(free.pendingSwitches.get('fuecoco')?.to, 'claude/claude-sonnet-5-6', 'with no set engine the limit switch is unchanged');
});

test('a dormant Medium worker can leave its Claude limit hold when Sol has room', async () => {
  const { resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
  const sol = { provider: 'codex', model: 'gpt-6.2-sol' };
  const sonnet = { provider: 'claude', model: 'claude-sonnet-5-6' };
  const haiku = { provider: 'claude', model: 'claude-haiku-4-5' };
  const now = 1_700_000_060_000;
  let strong = [];
  const h = createLimitBeatHarness({
    now,
    claudeSample: { updatedAt: now, fiveHour: { percent: 100, resetsAt: (now + 3_600_000) / 1000 } },
    roster: {
      live: [],
      dormant: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: false, current: sonnet, tier: 'medium' }]
    },
    agentWalk: (a) => resolveAgentWalk({
      tiers: { top: [], strong, medium: [sonnet], light: [haiku] },
      agentTier: a.tier, nowMs: now
    })
  });
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), true);

  strong = [sol];
  h.setNow(now + 20_000);
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), false);
});

test('a dormant local-only worker leaves a stale Codex hold without a remote switch', async () => {
  const now = 1_700_000_060_000;
  const h = createLimitBeatHarness({
    now,
    localOnlyAgents: ['fuecoco'],
    roster: {
      live: [],
      dormant: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: true, current: { provider: 'codex', model: 'gpt-6.2-sol' }, tier: 'medium' }]
    },
    agentWalk: () => { throw new Error('local-only worker must skip the provider quota walk'); }
  });
  h.limitWaits.set('fuecoco', { provider: 'codex', engine: 'codex', resetAtMs: now + 60_000, refused: true });
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), false);
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitSwitchDue'), false);
});

test('limitBeat wiring: pre-refusal cached sample under 100% is rejected and cannot delete limitHits or wake held agent', async () => {
  const refusalAtMs = 1_700_000_050_000;
  const resetAtMs = refusalAtMs + 3_600_000;
  const h = createLimitBeatHarness({
    now: refusalAtMs + 10_000,
    // Cached sample was taken 40s BEFORE the refusal
    codexSample: {
      updatedAt: refusalAtMs - 40_000,
      fiveHour: { percent: 25, windowMinutes: 300, resetsAt: Math.floor(resetAtMs / 1000) },
      weekly: { percent: 10, windowMinutes: 10080, resetsAt: Math.floor((refusalAtMs + 86_400_000) / 1000) },
      ordinaryUsageAllowed: true
    },
    agentHits: {
      fuecoco: { atMs: refusalAtMs, resetAtMs, message: "You've hit your usage limit." }
    }
  });

  await h.limitBeat();
  assert.equal(h.limitHits.has('codex'), true, 'pre-refusal cached sample must not delete limitHits on first beat');
  assert.equal(h.limitWaits.has('fuecoco'), true, 'agent must be placed in limitWaits');
  assert.equal(h.logged.some((e) => e.kind === 'capacity-restored'), false, 'must not emit capacity-restored from stale sample');

  // Second beat with same stale pre-refusal sample must also keep limitHits and limitWaits intact
  h.setNow(refusalAtMs + 20_000);
  await h.limitBeat();
  assert.equal(h.limitHits.has('codex'), true, 'pre-refusal cached sample must not delete limitHits on second beat');
  assert.equal(h.limitWaits.has('fuecoco'), true, 'agent must remain in limitWaits');
  assert.equal(h.logged.some((e) => e.kind === 'capacity-restored'), false);
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitResume'), false);
});

test('limitBeat wiring: newer post-refusal sample is accepted once and not re-emitted on subsequent beats', async () => {
  const refusalAtMs = 1_700_000_050_000;
  const resetAtMs = refusalAtMs + 3_600_000;
  const h = createLimitBeatHarness({
    now: refusalAtMs + 10_000,
    codexSample: {
      updatedAt: refusalAtMs - 40_000,
      fiveHour: { percent: 25, windowMinutes: 300, resetsAt: Math.floor(resetAtMs / 1000) },
      ordinaryUsageAllowed: true
    },
    agentHits: {
      fuecoco: { atMs: refusalAtMs, resetAtMs, message: "You've hit your usage limit." }
    }
  });

  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), true);

  // Fresh provider sample arrives 30s AFTER the refusal, before resetAtMs
  h.setNow(refusalAtMs + 35_000);
  h.setCodexSample({
    updatedAt: refusalAtMs + 30_000,
    fiveHour: { percent: 18, windowMinutes: 300, resetsAt: Math.floor(resetAtMs / 1000) },
    weekly: { percent: 10, windowMinutes: 10080, resetsAt: Math.floor((refusalAtMs + 86_400_000) / 1000) },
    ordinaryUsageAllowed: true
  });

  await h.limitBeat();
  assert.equal(h.limitHits.has('codex'), false, 'fresh sample clears limitHits');
  assert.equal(h.limitWaits.has('fuecoco'), false, 'fresh sample wakes held agent immediately');
  const views = h.ipcSent.filter((m) => m.channel === 'hive:limitWaits');
  assert.ok(views.length >= 2, 'the renderer heard the hold and then the release');
  assert.deepEqual(views.at(-1).payload, {}, 'the renderer drain no longer holds the woken agent');
  assert.equal(limitHold.deliveryHeldByLimit(views.at(-1).payload, 'fuecoco', false), false);
  const restoredEvents = h.logged.filter((e) => e.kind === 'capacity-restored');
  assert.equal(restoredEvents.length, 1);
  assert.deepEqual(restoredEvents[0].wokenAgents, ['fuecoco']);
  const resumes = h.ipcSent.filter((m) => m.channel === 'hive:limitResume');
  assert.equal(resumes.length, 1);
  assert.match(resumes[0].payload.text, /capacity has been restored/);

  // Next beat while transcript still has the old refusal and sample is unchanged: must NOT re-trigger
  h.setNow(refusalAtMs + 50_000);
  await h.limitBeat();
  assert.equal(h.limitHits.has('codex'), false, 'superseded refusal must not re-add limitHits');
  assert.equal(h.limitWaits.has('fuecoco'), false);
  assert.equal(h.logged.filter((e) => e.kind === 'capacity-restored').length, 1, 'capacity-restored emitted only once');
  assert.equal(h.ipcSent.filter((m) => m.channel === 'hive:limitResume').length, 1, 'hive:limitResume sent only once');
});

test('limitBeat wiring: hold and grace timers passing alone without fresh restored sample are rejected', async () => {
  const refusalAtMs = 1_700_000_050_000;
  const resetAtMs = refusalAtMs + 60_000;
  const h = createLimitBeatHarness({
    now: refusalAtMs + 5_000,
    codexSample: {
      updatedAt: refusalAtMs - 10_000,
      fiveHour: { percent: 30, windowMinutes: 300, resetsAt: Math.floor(resetAtMs / 1000) },
      ordinaryUsageAllowed: true
    },
    agentHits: {
      fuecoco: { atMs: refusalAtMs, resetAtMs, message: "You've hit your usage limit." }
    }
  });

  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), true);

  // Advance clock past both resetAtMs AND resumeAtMs (resetAtMs + RESUME_GRACE_MS), with no fresh confirmed sample
  h.setNow(resetAtMs + RESUME_GRACE_MS + 30_000);
  // Even if withResets synthetically zeroes the bucket (reset: true) on the old sample timestamp, it is not a fresh sample
  h.setCodexSample({
    updatedAt: refusalAtMs,
    fiveHour: { percent: 0, windowMinutes: 300, reset: true },
    ordinaryUsageAllowed: true
  });
  await h.limitBeat();
  assert.equal(h.limitHits.has('codex'), true, 'timers expiring alone must not delete limitHits');
  assert.equal(h.limitWaits.has('fuecoco'), true, 'timers expiring alone must not release limitWaits without capacity restoration');
  assert.equal(h.logged.some((e) => e.kind === 'capacity-restored'), false);
  assert.equal(h.logged.some((e) => e.kind === 'limit-resume'), false);
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitResume'), false);
});

test('limitBeat wiring: a silent agent held at its limit takes no stall rung and sends no mail until resetAt, then escalates', async () => {
  const MIN = 60_000;
  const refusalAtMs = 1_700_000_050_000;
  const resetAtMs = refusalAtMs + 3 * 60 * MIN;
  const h = createLimitBeatHarness({
    now: refusalAtMs + 10_000,
    silent: true,
    codexSample: {
      updatedAt: refusalAtMs - 40_000,
      fiveHour: { percent: 25, windowMinutes: 300, resetsAt: Math.floor(resetAtMs / 1000) },
      ordinaryUsageAllowed: true
    },
    agentHits: { fuecoco: { atMs: refusalAtMs, resetAtMs, message: "You've hit your usage limit." } }
  });
  const rungs = () => h.logged.filter((e) => e.kind === 'stall-ladder').map((e) => e.rung);

  for (let at = refusalAtMs + 10_000; at < resetAtMs; at += 2 * MIN) {
    h.setNow(at);
    await h.limitBeat();
  }
  assert.equal(h.logged.filter((e) => e.kind === 'limit-hold').length, 1, 'the agent was held the whole time');
  assert.equal(h.limitWaits.get('fuecoco')?.resetAtMs, resetAtMs);
  assert.deepEqual(rungs(), []);
  assert.deepEqual(h.mailed, []);

  for (const after of [MIN, 12 * MIN]) {
    h.setNow(resetAtMs + after);
    await h.limitBeat();
  }
  assert.deepEqual(rungs(), ['escalate']);
  assert.equal(h.mailed.length, 1);
  assert.match(h.mailed[0].subject, /No model progress: Fuecoco/);
});

test('limitBeat wiring: closing-time retains limit hold when capacity restores until closing time ends', async () => {
  const refusalAtMs = 1_700_000_050_000;
  const resetAtMs = refusalAtMs + 3_600_000;
  const h = createLimitBeatHarness({
    now: refusalAtMs + 5_000,
    closingActive: true,
    codexSample: {
      updatedAt: refusalAtMs - 10_000,
      fiveHour: { percent: 40, windowMinutes: 300, resetsAt: Math.floor(resetAtMs / 1000) },
      ordinaryUsageAllowed: true
    },
    agentHits: {
      fuecoco: { atMs: refusalAtMs, resetAtMs, message: "You've hit your usage limit." }
    }
  });

  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), true);

  // Fresh sample arrives while closingTime is active
  h.setNow(refusalAtMs + 20_000);
  h.setCodexSample({
    updatedAt: refusalAtMs + 15_000,
    fiveHour: { percent: 10, windowMinutes: 300, resetsAt: Math.floor(resetAtMs / 1000) },
    ordinaryUsageAllowed: true
  });
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), true, 'agent must stay held in limitWaits during closing time');
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitResume'), false, 'must not resume during closing time');
  assert.equal(h.logged.filter((e) => e.kind === 'capacity-restored').length, 1);

  // Subsequent beat during closing time must not re-emit capacity-restored
  h.setNow(refusalAtMs + 30_000);
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), true);
  assert.equal(h.logged.filter((e) => e.kind === 'capacity-restored').length, 1, 'no duplicate event during closing time');

  // Once closing time is cancelled/ended, next beat resumes the held agent immediately (before resetAtMs)
  h.setClosingActive(false);
  h.setNow(refusalAtMs + 40_000);
  await h.limitBeat();
  assert.equal(h.limitWaits.has('fuecoco'), false, 'agent released once closing time ends');
  const resumes = h.ipcSent.filter((m) => m.channel === 'hive:limitResume');
  assert.equal(resumes.length, 1);
  assert.match(resumes[0].payload.text, /capacity has been restored/);
});

// Card snip-20261208-161052: a worker parked on agy's folder-trust prompt is an engine failure.
// These run the production limitBeat and refusedEntry with a real AgyTrustWatch.
const TRUST_NOW = 1_700_000_060_000;
const TRUST_AGY = { provider: 'antigravity', model: 'gemini-4-neon-medium' };
const TRUST_CODEX = { provider: 'codex', model: 'gpt-5' };
const TRUST_SCREEN = fs.readFileSync(path.join(__dirname, 'fixtures', 'agy-trust.screen.txt'), 'utf8');

function trustFailedWatch() {
  const { AgyTrustWatch } = loadTs('src/main/quotaWatch.ts');
  const watch = new AgyTrustWatch();
  assert.equal(watch.observe('fuecoco', TRUST_SCREEN, '/srv/w/fuecoco', 1_700_000_000_000, TRUST_NOW - 1_000), true);
  return watch;
}

function trustHarness(watch, walk) {
  return createLimitBeatHarness({
    now: TRUST_NOW,
    codexSample: { updatedAt: TRUST_NOW, fiveHour: { percent: 10, windowMinutes: 300, resetsAt: (TRUST_NOW + 3_600_000) / 1000 }, ordinaryUsageAllowed: true },
    roster: { live: [{ id: 'fuecoco', name: 'Fuecoco', isGod: false, pinned: false, current: TRUST_AGY, tier: 'medium', walk }], dormant: [] },
    agyTrustWatch: watch,
    // The prompt's footer repaints, so the terminal never reads as quiet.
    lastOutputAt: () => TRUST_NOW
  });
}

test('agy trust backstop: limitBeat switches a trust-failed agy worker off agy at once, busy terminal or not', async () => {
  const h = trustHarness(trustFailedWatch(), [TRUST_AGY, TRUST_CODEX]);
  await h.limitBeat();
  assert.ok(h.ipcSent.some((m) => m.channel === 'hive:limitSwitchDue' && m.payload.agentId === 'fuecoco'), 'the renderer is told to restart the worker');
  assert.deepEqual(h.pendingSwitches.get('fuecoco')?.toEntry, TRUST_CODEX);
});

test('agy trust backstop control: the same agy worker with no trust failure stays put', async () => {
  const { AgyTrustWatch } = loadTs('src/main/quotaWatch.ts');
  const h = trustHarness(new AgyTrustWatch(), [TRUST_AGY, TRUST_CODEX]);
  await h.limitBeat();
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitSwitchDue'), false);
  assert.equal(h.pendingSwitches.has('fuecoco'), false);
});

test('agy trust backstop: with no other engine the worker is held until the trust hold ends, not left idle', async () => {
  const watch = trustFailedWatch();
  const until = watch.failure('fuecoco', TRUST_NOW).untilMs;
  const h = trustHarness(watch, [TRUST_AGY]);
  await h.limitBeat();
  assert.equal(h.ipcSent.some((m) => m.channel === 'hive:limitSwitchDue'), false);
  assert.equal(h.limitWaits.get('fuecoco')?.engine, 'agy');
  assert.equal(h.limitWaits.get('fuecoco')?.resetAtMs, until);
});

test('agy trust backstop: refusedEntry refuses agy only for the failed worker and only until the hold ends', () => {
  const watch = trustFailedWatch();
  const until = watch.failure('fuecoco', TRUST_NOW).untilMs;
  const h = trustHarness(watch, [TRUST_AGY, TRUST_CODEX]);
  assert.equal(h.refusedEntry(TRUST_AGY, TRUST_NOW, 'fuecoco'), true);
  assert.equal(h.refusedEntry(TRUST_AGY, TRUST_NOW, 'sprigatito'), false);
  assert.equal(h.refusedEntry(TRUST_CODEX, TRUST_NOW, 'fuecoco'), false);
  assert.equal(h.refusedEntry(TRUST_AGY, until, 'fuecoco'), false);
});

test('limitBeat clears a pending switch whose agent has no PTY, with its checkpoint restart', async () => {
  const now = 1_700_000_060_000;
  const h = createLimitBeatHarness({ now, roster: { live: [], dormant: [] } });
  h.pendingSwitches.set('ghost', { toEntry: { provider: 'claude', model: 'claude-sonnet-5-6' }, proposedAt: now });
  h.checkpointRestarts.set('ghost', 1);
  await h.limitBeat();
  assert.equal(h.pendingSwitches.has('ghost'), false);
  assert.equal(h.checkpointRestarts.has('ghost'), false);
  assert.deepEqual(h.switcherCalls, [['completed', 'ghost']]);
});
