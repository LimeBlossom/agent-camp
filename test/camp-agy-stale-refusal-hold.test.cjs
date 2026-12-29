'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { AgyRefusalStore } = loadTs('src/main/agyRefusals.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const engineChoice = loadTs('src/main/engineChoice.ts');
const agyQuotaParse = loadTs('src/main/agyQuotaParse.ts');
const providerLimits = loadTs('src/main/providerLimits.ts');
const limitHold = loadTs('src/shared/limitHold.ts');
const tierPick = loadTs('src/main/tierPick.ts');
const { noProgressPendingWork, campHeldCardIds } = loadTs('src/main/quotaWatch.ts');
const { isLocalModel, isLocalOnlyAgent } = loadTs('src/main/localEngine.ts');
const { isCreditsOnly } = loadTs('src/main/creditsOnly.ts');
const { sameEntry } = loadTs('src/shared/modelEntry.ts');
const { agentStamp, setAgentTimeZoneReader } = loadTs('src/main/agentTime.ts');
const { HARD_MODEL_WAIT, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

function writePersistedRefusals(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stale-refusal-'));
  const file = path.join(dir, 'agy-model-refusals.json');
  const writer = new AgyRefusalStore();
  writer.load(file);
  for (const r of records) writer.record(r);
  return { dir, file };
}

function createHarness({ now, refusalsPath, agySample = null, roster } = {}) {
  const source = indexSource();
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const fnNames = [
    'engineWindows',
    'exhaustedEngines',
    'engineReadings',
    'refusedEntry',
    'currentForNotice',
    'candidateFor',
    'holdDormantHardStep',
    'stallWorkOf',
    'limitBeat'
  ];
  const bodies = fnNames.map((name) => {
    const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
    assert.ok(node, `production function ${name} exists in src/main/index.ts`);
    return node.getText(ast);
  }).join('\n');

  let currentNow = now;
  let currentAgySample = agySample;
  const logged = [];
  const sent = [];
  const ipcSent = [];
  const limitHits = new Map();
  const previouslyExhausted = new Map();
  const restoredAt = new Map();
  const agyRefusals = new AgyRefusalStore();
  const limitWaits = new (loadTs('src/main/limitWaitTable.ts').LimitWaitTable)((waits) => {
    ipcSent.push({ channel: 'hive:limitWaits', payload: waits });
  });
  const pendingSwitches = new Map();
  const checkpointRestarts = new Map();
  const switcherCalls = [];
  const ptyToAgent = new Map();
  const liveSessions = new Map();
  const liveWorkers = new Set();

  class MockDate extends Date {
    static now() { return currentNow; }
  }

  const defaultRoster = roster ?? {
    live: [{
      id: 'pikachu',
      name: 'Pikachu',
      isGod: true,
      pinned: false,
      current: { provider: 'claude', model: 'triage-local' },
      tier: 'strong',
      walk: [
        { provider: 'antigravity', model: 'gemini-4-neon-medium' },
        { provider: 'claude', model: 'triage-local' }
      ]
    }],
    dormant: []
  };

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
    readClaudeLimits: () => null,
    readCodexLimits: () => null,
    readAgyQuota: () => currentAgySample,
    limitHits,
    previouslyExhausted,
    restoredAt,
    limitWaits,
    agentSdkScheduler: { isRunning: () => false },
    pendingSwitches,
    ptyToAgent,
    liveSessions,
    liveWorkers,
    ensureRefusalsLoaded: () => { if (refusalsPath) agyRefusals.load(refusalsPath); },
    refreshAgyRefusals: () => {},
    agyRefusals,
    agyTrustWatch: { isFailed: () => false, failure: () => undefined },
    agentLimitHitAsync: async () => null,
    liveModelOf: () => undefined,
    hive: {
      registry: () => ({ godId: 'pikachu', agents: { pikachu: { name: 'Pikachu', provider: 'claude', isGod: true } } }),
      tasks: () => ({ tasks: [] }),
      inbox: () => [],
      wakingInbox: () => [], heldOff: () => false, heldOffCards: () => [], heldOffId: () => false,
      appendLog: (evt) => logged.push(evt),
      root: () => (refusalsPath ? path.dirname(refusalsPath) : null),
      send: (m) => { sent.push(m); }
    },
    tasksOf: (t) => t.tasks ?? [],
    dormantWakeReason: () => null,
    closingTime: { isActive: () => false },
    turnsHeld: () => false,
    ptyForAgent: () => null,
    ptyManager: { lastOutputAt: () => 0 },
    WORKER_WAKE_IDLE_MS: 1000,
    SWITCH_REPROPOSE_MS: 60_000,
    liveWebContents: () => ({ send: (channel, payload) => ipcSent.push({ channel, payload }) }),
    limitRosterAgents: () => defaultRoster,
    agentWalk: (a) => resolveAgentWalk({
      tiers: {
        top: [],
        strong: a.walk ?? [{ provider: 'antigravity', model: 'gemini-4-neon-medium' }, { provider: 'claude', model: 'triage-local' }],
        medium: [],
        light: []
      },
      agentTier: a.tier ?? 'strong',
      nowMs: currentNow
    }),
    pickByTier: tierPick.pickByTier,
    pickAgentEntry: tierPick.pickAgentEntry,
    hardStepEntry: tierPick.hardStepEntry,
    isLocalModel,
    HARD_MODEL_WAIT,
    engineSetOnCard: () => undefined,
    dormantCardEngine: () => null,
    isAgentSdkAgent: () => false,
    holdDormantCardEngine: () => assert.fail('no card here sets an engine'),
    entryLabel: (e) => `${e.provider}/${e.model ?? 'default'}`,
    writeHandoff: async () => {},
    limitLockNotices: new providerLimits.LimitLockNotices(() => false, () => {}),
    codexResetCreditNotices: { check: () => {} },
    reservationExpiryNotices: { check: () => {} },
    parseReservations: () => [],
    offTranscriptUsage: () => undefined,
    readClaudeResetGrants: () => undefined,
    claudeResetGrantNotices: { check: () => {} },
    readConfig: () => ({}),
    isLocalOnlyAgent,
    cardDifficulty: () => null,
    isCreditsOnly,
    noticeKey: () => 'k',
    existsSync: () => false,
    join: (...parts) => parts.join('/'),
    noProgressWatch: { check: () => false },
    runStallLadderBeat: loadTs('src/main/stallLadder.ts').runStallLadderBeat,
    createStallActs: loadTs('src/main/stallLadder.ts').createStallActs,
    stallNudgeHandler: { nudge: async () => 'skipped' },
    restartStalled: () => {},
    releaseStalled: () => {},
    stallLadder: new (loadTs('src/main/stallLadder.ts').StallLadder)({ rungMs: 10 * 60_000 }),
    unstartedTodoCardIds: loadTs('src/main/stallLadder.ts').unstartedTodoCardIds,
    agentAtRest: () => false,
    idleStallNudged: new Map(),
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
    stallGate: loadTs('src/main/stallLadder.ts').stallGate,
    stallWorkFor: loadTs('src/main/stallWork.ts').stallWorkFor,
    StallSkipLog: loadTs('src/main/stallWork.ts').StallSkipLog,
    openCards: loadTs('src/main/todoNudge.ts').openCards,
    stuckEscalator: { holds: () => false },
    todoNudger: { nudgeCards: (_id, cards) => [...cards], quietMs: () => null },
    noProgressPendingWork,
    campHeldCardIds,
    unityBroker: { waitingCardIds: () => new Set() },
    telemetry: { snapshot: () => ({ usage: [] }) },
    agyUsageSample: () => undefined,
    lastWorkAt: () => currentNow,
    modelActivityAt: () => currentNow,
    claudeFallbackFor: () => [],
    sameEntry,
    agentStamp,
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
    stuckEscalator: { holds: () => false, sweepMoved: () => {} },
    console: { log: () => {}, error: () => {}, warn: () => {} }
  };

  const compiled = ts.transpileModule(bodies, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText;
  const fns = new Function(...Object.keys(bindings), `${compiled}\nreturn { ${fnNames.join(',')} };`)(...Object.values(bindings));

  const pickerLogs = [];
  const picker = createAgentPicker({
    now: () => currentNow,
    nextCard: () => ({ id: 'card-1', title: 'Test card', kind: 'code', status: 'todo', assignee: 'pikachu', difficulty: 'normal' }),
    walk: () => resolveAgentWalk({
      tiers: {
        top: [],
        strong: [
          { provider: 'antigravity', model: 'gemini-4-neon-medium' },
          { provider: 'antigravity', model: 'gemini-3.8-flash-high' },
          { provider: 'claude', model: 'triage-local' }
        ],
        medium: [],
        light: []
      },
      agentTier: 'strong',
      nowMs: currentNow
    }),
    pin: () => null,
    usable: (id, e) => !fns.refusedEntry(e, currentNow, id) && !providerLimits.isExhausted(fns.exhaustedEngines(currentNow), engineChoice.engineFor(e.provider, e.model), currentNow),
    readings: () => fns.engineReadings(currentNow),
    candidateOf: (id, e) => fns.candidateFor(e, id),
    ledger: () => {},
    log: (row) => pickerLogs.push(row),
    reportPin: () => {}
  });

  return {
    ...fns,
    limitHits,
    previouslyExhausted,
    restoredAt,
    limitWaits,
    pendingSwitches,
    checkpointRestarts,
    switcherCalls,
    agyRefusals,
    logged,
    sent,
    picker,
    pickerLogs,
    setNow: (ms) => { currentNow = ms; },
    setAgySample: (s) => { currentAgySample = s; }
  };
}

function makeAgyQuota(at, { gem = 100, claude = 100 } = {}) {
  return {
    at,
    pools: [
      { name: 'GEMINI MODELS', label: 'gem', weekly: { remaining: gem }, fiveHour: { remaining: gem } },
      { name: 'CLAUDE AND GPT MODELS', label: 'claude', weekly: { remaining: claude }, fiveHour: { remaining: claude } }
    ]
  };
}

test('persisted stale agy refusal older than fresh restored meter sample clears hold after restart', async () => {
  const refusalAtMs = 1_796_058_042_267;
  const resetAtMs = 1_796_281_317_000;
  const now = refusalAtMs + 23.5 * 3_600_000;
  const sampleAt = now - 30_000;

  const { dir, file } = writePersistedRefusals([
    {
      agentId: 'quaxly-mulcpt5f',
      model: 'gemini-4-neon-medium',
      errorId: 'err-stale-neon-1',
      source: 'server',
      atMs: refusalAtMs,
      seenAtMs: refusalAtMs + 1000,
      resetAtMs,
      message: 'Individual quota reached.'
    },
    {
      agentId: 'quaxly-mulcpt5f',
      model: 'gemini-3.8-flash-high',
      errorId: 'err-stale-flash-1',
      source: 'server',
      atMs: refusalAtMs - 5_000,
      seenAtMs: refusalAtMs - 4_000,
      resetAtMs,
      message: 'Individual quota reached.'
    }
  ]);

  try {
    // Fresh post-restart state: empty previouslyExhausted, limitHits, limitWaits, restoredAt
    const h = createHarness({
      now,
      refusalsPath: file,
      agySample: makeAgyQuota(sampleAt, { gem: 100, claude: 100 })
    });

    await h.limitBeat();

    const restored = h.logged.filter((e) => e.kind === 'capacity-restored' && e.engine === 'agy');
    assert.equal(restored.length, 1, 'limitBeat must emit capacity-restored for agy when persisted refusal is older than fresh restored sample');

    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, now, 'pikachu'), false, 'gemini-4-neon-medium must no longer be refused');
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'gemini-3.8-flash-high' }, now, 'pikachu'), false, 'other agy models must no longer be refused');
    assert.equal(h.candidateFor({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, 'pikachu').blocked, false);

    const pick = h.picker.choose({ agentId: 'pikachu', isGod: true, current: { provider: 'claude', model: 'triage-local' } });
    assert.deepEqual(pick.entry, { provider: 'antigravity', model: 'gemini-4-neon-medium' }, 'Pikachu must pick restored Gemini 4 Neon instead of triage-local');
    const modelPick = h.pickerLogs.find((r) => r.kind === 'model-pick');
    assert.ok(modelPick, 'model-pick log emitted');
    assert.equal(modelPick.chosen, 'antigravity/gemini-4-neon-medium');
    assert.equal(modelPick.skipped.some((s) => s.why === 'hold'), false, 'gemini-4-neon-medium must not be skipped as why: "hold"');

    // Subsequent beat with same restored sample must not re-emit capacity-restored
    h.setNow(now + 15_000);
    await h.limitBeat();
    assert.equal(h.logged.filter((e) => e.kind === 'capacity-restored' && e.engine === 'agy').length, 1, 'must not spam capacity-restored on subsequent beats');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refusal newer than meter sample remains blocked until a newer restored sample arrives', async (t) => {
  setAgentTimeZoneReader(() => 'America/Chicago');
  t.after(() => setAgentTimeZoneReader(null));
  const sampleAt = 1_796_142_600_000;
  const refusalAtMs = sampleAt + 20_000;
  const resetAtMs = refusalAtMs + 48 * 3_600_000;
  const now = refusalAtMs + 10_000;

  const { dir, file } = writePersistedRefusals([
    {
      agentId: 'quaxly-mulcpt5f',
      model: 'gemini-4-neon-medium',
      errorId: 'err-newer-neon-1',
      source: 'server',
      atMs: refusalAtMs,
      seenAtMs: refusalAtMs + 500,
      resetAtMs,
      message: 'Individual quota reached.'
    },
    {
      agentId: 'quaxly-mulcpt5f',
      model: 'gemini-3.8-flash-high',
      errorId: 'err-newer-flash-1',
      source: 'server',
      atMs: refusalAtMs,
      seenAtMs: refusalAtMs + 500,
      resetAtMs,
      message: 'Individual quota reached.'
    }
  ]);

  try {
    const h = createHarness({
      now,
      refusalsPath: file,
      agySample: makeAgyQuota(sampleAt, { gem: 100 })
    });

    await h.limitBeat();
    const notice = h.sent.find((m) => m.subject === 'Quota refusal: quaxly-mulcpt5f');
    assert.ok(notice, 'the quota refusal notice is sent');
    assert.match(notice.body, /resets 2026-12-03 10:30 CST\. Source: server; first seen 2026-12-01 10:30 CST;/, notice.body);
    assert.equal(h.logged.some((e) => e.kind === 'capacity-restored' && e.engine === 'agy'), false, 'pre-refusal meter sample must not clear newer refusal');
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, now, 'pikachu'), true, 'newer refusal must stay blocked');
    assert.equal(h.candidateFor({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, 'pikachu').blocked, true);

    const pick = h.picker.choose({ agentId: 'pikachu', isGod: true, current: { provider: 'claude', model: 'triage-local' } });
    assert.deepEqual(pick.entry, { provider: 'claude', model: 'triage-local' });
    const modelPick = h.pickerLogs.find((r) => r.kind === 'model-pick');
    assert.equal(modelPick.skipped[0].entry, 'antigravity/gemini-4-neon-medium');
    assert.equal(modelPick.skipped[0].why, 'hold');

    // Once a sample strictly newer than refusalAtMs arrives with remaining > 0%, it clears
    const newerNow = refusalAtMs + 60_000;
    h.setNow(newerNow);
    h.setAgySample(makeAgyQuota(refusalAtMs + 50_000, { gem: 100 }));
    await h.limitBeat();
    assert.equal(h.logged.filter((e) => e.kind === 'capacity-restored' && e.engine === 'agy').length, 1);
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, newerNow, 'pikachu'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refusal older than meter sample still at 0% remaining (100% used) remains blocked', async () => {
  const refusalAtMs = 1_796_058_042_267;
  const resetAtMs = 1_796_281_317_000;
  const now = refusalAtMs + 3_600_000;
  const sampleAt = now - 10_000;

  const { dir, file } = writePersistedRefusals([
    {
      agentId: 'quaxly-mulcpt5f',
      model: 'gemini-4-neon-medium',
      errorId: 'err-spent-neon-1',
      source: 'server',
      atMs: refusalAtMs,
      seenAtMs: refusalAtMs + 500,
      resetAtMs,
      message: 'Individual quota reached.'
    }
  ]);

  try {
    const h = createHarness({
      now,
      refusalsPath: file,
      agySample: makeAgyQuota(sampleAt, { gem: 0 })
    });

    await h.limitBeat();
    assert.equal(h.logged.some((e) => e.kind === 'capacity-restored' && e.engine === 'agy'), false, 'exhausted meter must not trigger restoration');
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, now, 'pikachu'), true, 'refusal must remain blocked when meter is at 0% remaining');
    assert.equal(h.candidateFor({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, 'pikachu').blocked, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('per-engine scoping: restoring agy does not unblock exhausted or newer agy-claude refusals', async () => {
  const refusalAtMs = 1_796_058_042_267;
  const resetAtMs = 1_796_281_317_000;
  const now = refusalAtMs + 3_600_000;
  const sampleAt = now - 30_000;

  const { dir, file } = writePersistedRefusals([
    {
      agentId: 'quaxly-mulcpt5f',
      model: 'gemini-4-neon-medium',
      errorId: 'err-scope-gem',
      source: 'server',
      atMs: refusalAtMs,
      seenAtMs: refusalAtMs + 500,
      resetAtMs,
      message: 'Individual quota reached.'
    },
    {
      agentId: 'worker-claude',
      model: 'claude-opus-5-5-high',
      errorId: 'err-scope-claude',
      source: 'server',
      atMs: refusalAtMs,
      seenAtMs: refusalAtMs + 500,
      resetAtMs,
      message: 'Individual quota reached.'
    }
  ]);

  try {
    // gem pool restored (100%), claude pool still exhausted (0%)
    const h = createHarness({
      now,
      refusalsPath: file,
      agySample: makeAgyQuota(sampleAt, { gem: 100, claude: 0 })
    });

    await h.limitBeat();
    assert.deepEqual(
      h.logged.filter((e) => e.kind === 'capacity-restored').map((e) => e.engine),
      ['agy'],
      'only agy should be restored'
    );
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, now, 'pikachu'), false, 'agy model unblocked');
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'claude-opus-5-5-high' }, now, 'worker-claude'), true, 'agy-claude refusal must remain blocked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('per-engine timestamp scoping: restoring agy with sample between agy and agy-claude refusals keeps agy-claude blocked', async () => {
  const sampleAt = 1_796_142_600_000;
  const oldGemRefusalAt = sampleAt - 60_000;
  const newClaudeRefusalAt = sampleAt + 30_000;
  const resetAtMs = sampleAt + 48 * 3_600_000;
  const now = sampleAt + 60_000;

  const { dir, file } = writePersistedRefusals([
    {
      agentId: 'quaxly-mulcpt5f',
      model: 'gemini-4-neon-medium',
      errorId: 'err-gem-old',
      source: 'server',
      atMs: oldGemRefusalAt,
      seenAtMs: oldGemRefusalAt + 500,
      resetAtMs,
      message: 'Individual quota reached.'
    },
    {
      agentId: 'worker-claude',
      model: 'claude-opus-5-5-high',
      errorId: 'err-claude-new',
      source: 'server',
      atMs: newClaudeRefusalAt,
      seenAtMs: newClaudeRefusalAt + 500,
      resetAtMs,
      message: 'Individual quota reached.'
    }
  ]);

  try {
    const h = createHarness({
      now,
      refusalsPath: file,
      agySample: makeAgyQuota(sampleAt, { gem: 100, claude: 100 })
    });

    await h.limitBeat();
    assert.deepEqual(
      h.logged.filter((e) => e.kind === 'capacity-restored').map((e) => e.engine),
      ['agy'],
      'only agy should restore when agy-claude refusal is newer than sample'
    );
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, now, 'pikachu'), false);
    assert.equal(h.refusedEntry({ provider: 'antigravity', model: 'claude-opus-5-5-high' }, now, 'worker-claude'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limitBeat clears a pending switch whose agent has no PTY, with its checkpoint restart', async () => {
  const now = 1_796_058_042_267;
  const h = createHarness({ now, agySample: makeAgyQuota(now - 30_000) });
  h.pendingSwitches.set('ghost', { toEntry: { provider: 'claude', model: 'claude-sonnet-5-6' }, proposedAt: now });
  h.checkpointRestarts.set('ghost', 1);
  await h.limitBeat();
  assert.equal(h.pendingSwitches.has('ghost'), false);
  assert.equal(h.checkpointRestarts.has('ghost'), false);
  assert.deepEqual(h.switcherCalls, [['completed', 'ghost']]);
});
