'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { createAgentPicker, claudeFallback } = loadTs('src/main/agentPick.ts');
const { HARD_MODEL_WAIT, cardWalkFields, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');
const { hardStepEntry, hardStepEntryHasRoom } = loadTs('src/main/tierPick.ts');
const { entryLabel } = loadTs('src/shared/modelEntry.ts');
const { LOCAL_MODEL } = loadTs('src/main/localEngine.ts');
const { inferAgentProvider } = loadTs('src/shared/agentProvider.ts');

const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-4-5' };
const LOCAL = { provider: 'claude', model: LOCAL_MODEL };
const TIERS = { top: [ASTRA], strong: [OPUS, SOL], medium: [SONNET], light: [HAIKU, LOCAL] };
const HARD = { id: 'c', kind: 'code', difficulty: 'hard' };
const NOW = Date.parse('2026-11-30T23:00:00Z');
const spent = { percent: 100, roomAtMs: NOW + 60_000 };

function picker(overrides = {}) {
  const state = { card: HARD, readings: {}, tiers: TIERS, ...overrides };
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => state.card,
    walk: (_id, _step, card) => {
      const { step, difficulty, escalation } = cardWalkFields(card);
      return resolveAgentWalk({
        ...state, agentTier: 'medium', nowMs: NOW, difficulty, escalation, kind: step?.kind
      });
    },
    pin: () => state.pin ?? null,
    usable: (_id, e) => (state.readings[e.model]?.percent ?? 0) < 100,
    readings: () => state.readings,
    candidateOf: (_id, e) => ({ engine: e.model, label: e.model }),
    fallback: () => state.fallback ?? claudeFallback(state.tiers),
    limitTarget: () => state.target ?? null,
    ledger: () => {},
    reportPin: () => {}
  });
  return { state, choose: (current) => p.choose({ agentId: 'w', isGod: false, current }) };
}

function waiting(result) {
  assert.equal(result.entry, null, result.reason);
  assert.equal(result.quotaBlocked, true, result.reason);
  assert.match(result.reason, /hard|strong/i);
  assert.match(result.reason, /wait|unavailable|blocked/i);
}

for (const [tier, lower] of [['medium', SONNET], ['light', HAIKU]]) {
  test(`hard fresh start waits with strong spent and ${tier} available`, () => {
    const { choose } = picker({
      tiers: { ...TIERS, medium: tier === 'medium' ? [lower] : [], light: tier === 'light' ? [lower] : [] },
      readings: { [OPUS.model]: spent, [SOL.model]: spent }
    });
    waiting(choose());
  });
}

test('hard fresh start picks Sol when Opus is spent and Sol is eligible', () => {
  const { choose } = picker({ readings: { [OPUS.model]: spent } });
  assert.deepEqual(choose().entry, SOL);
});

test('hard fresh start waits when no strong model can run and resumes picking when one can', () => {
  let available = false;
  const { choose } = picker({ exclusion: (e) => available && e === SOL ? null : 'cannot run here' });
  waiting(choose(SONNET));
  available = true;
  assert.deepEqual(choose(SONNET).entry, SOL);
});

test('easy tests on a hard card use light, and the hard implementation drops that session pick', () => {
  const steps = [{ title: 'tests', kind: 'code', difficulty: 'easy' }, { title: 'implement', kind: 'code' }];
  const { state, choose } = picker({ card: { ...HARD, steps } });
  assert.deepEqual(choose().entry, HAIKU);
  state.card = { ...state.card, testsReady: { then: 'implement' } };
  assert.deepEqual(choose(HAIKU).entry, OPUS);
});

for (const [source, entry] of [['stored', SONNET], ['fresh-restart', LOCAL]]) {
  test(`hard fresh start ignores a ${source} pin below strong`, () => {
    const { choose } = picker({ pin: { source, entry } });
    assert.deepEqual(choose(entry).entry, OPUS);
  });
}

for (const [name, engine, expected] of [['below strong', SONNET, OPUS], ['a local model', LOCAL, OPUS], ['an eligible strong', SOL, SOL]]) {
  test(`hard card engine ${name} ${expected === SOL ? 'is honoured' : 'is ignored for the strong walk'}`, () => {
    const { choose } = picker({ card: { ...HARD, engine: `${engine.provider}/${engine.model}` } });
    const result = choose();
    assert.deepEqual(result.entry, expected);
    if (expected !== SOL) assert.match(result.reason, /card engine .* ignored: ineligible for the hard step/);
  });
}

test('hard card engine on the strong walk with no quota waits for that engine', () => {
  const { choose } = picker({ card: { ...HARD, engine: `${OPUS.provider}/${OPUS.model}` }, readings: { [OPUS.model]: spent } });
  const result = choose();
  assert.equal(result.entry, null);
  assert.equal(result.quotaBlocked, true);
  assert.match(result.reason, /waiting for card engine .* \(no available quota\)/);
});

test('hard fresh start still honours an eligible strong pin', () => {
  const { choose } = picker({ pin: { source: 'stored', entry: SOL } });
  assert.deepEqual(choose(OPUS).entry, SOL);
});

test('a reservation for the current kind does not promote a light model above the floor', () => {
  const { choose } = picker({
    reservations: [{ provider: 'claude', model: HAIKU.model, kinds: ['code'], until: '2027-01-01T00:00:00Z' }]
  });
  assert.deepEqual(choose().entry, OPUS);
});

for (const target of [SONNET, LOCAL]) {
  test(`hard restart cannot reuse the limit-switch target ${target.model}`, () => {
    const { choose } = picker({
      tiers: { top: [], strong: [SOL], medium: [], light: [] },
      readings: { [SOL.model]: spent },
      target
    });
    waiting(choose(target));
  });
}

test('hard restart excludes the generic Claude fallback when the strong walk is spent', () => {
  const { choose } = picker({
    tiers: { top: [], strong: [SOL], medium: [], light: [] },
    readings: { [SOL.model]: spent },
    fallback: [SONNET]
  });
  waiting(choose(SONNET));
});

test('hard restart discards a previously kept pick after it drops below strong', () => {
  const { state, choose } = picker();
  assert.deepEqual(choose().entry, OPUS);
  state.tiers = { ...TIERS, strong: [SOL], medium: [OPUS, SONNET] };
  const next = choose(OPUS);
  assert.deepEqual(next.entry, SOL);
  assert.equal(next.kept, false);
});

test('hard restart walks top after escalation, falls to strong, then waits for eligible quota', () => {
  const { state, choose } = picker({ card: { ...HARD, escalation: { source: 'self', reason: 'needs more context', step: 1 } } });
  assert.deepEqual(choose().entry, ASTRA);
  state.readings[ASTRA.model] = spent;
  assert.deepEqual(choose(ASTRA).entry, OPUS);
  state.readings[OPUS.model] = spent;
  state.readings[SOL.model] = spent;
  waiting(choose(OPUS));
  delete state.readings[SOL.model];
  assert.deepEqual(choose(OPUS).entry, SOL);
});

const { renameHold } = loadTs('src/main/agentRenameFiles.ts');

function mainFunction(name, bindings, extra = []) {
  const source = indexSource();
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const functions = [name, ...extra].map((id) => (
    ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === id).getText(ast)
  ));
  const compiled = ts.transpileModule(functions.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}\nreturn ${name};`)(...Object.values(bindings));
}

test('direct worker resume cannot reach process setup with a model below the hard card floor', async () => {
  const setup = new Error('process setup reached');
  const readings = { [OPUS.model]: spent, [SOL.model]: spent };
  const { choose } = picker({ readings });
  const bindings = {
    expandTilde: (s) => s,
    readConfig: () => ({}),
    isLocalOnlyAgent: loadTs('src/main/localEngine.ts').isLocalOnlyAgent,
    inferAgentProvider,
    isClaudeProvider: (p) => p === 'claude',
    hive: { root: () => null, launchCard: () => ({ difficulty: 'hard' }) },
    renameHold,
    cardWalkFields: loadTs('src/shared/modelTiers.ts').cardWalkFields,
    isGodAgent: () => false,
    agentWalk: () => choose().walk,
    hardStepEntry,
    hardStepEntryHasRoom,
    HARD_MODEL_WAIT,
    entryLabel,
    candidateFor: (e) => ({ engine: e.model }),
    engineReadings: () => readings,
    isExhausted: () => false,
    exhaustedEngines: () => ({}),
    spawnModelArg: (_p, args) => args[1],
    analytics: { track: () => { throw setup; } }
  };
  const launch = mainFunction('spawnAgentProcess', bindings, ['hardLaunchError']);
  const result = await launch({
    id: 'pty-w', cwd: '/tmp', command: 'claude', args: ['--model', SONNET.model], resume: true,
    hive: { id: 'w', name: 'Worker', cwd: '/tmp' }
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /hard|strong/i);
});

test('direct stale local-only launch refuses before setup, including strict Codex resume', async () => {
  const local = loadTs('src/main/localEngine.ts');
  const logs = [];
  const launch = mainFunction('spawnAgentProcess', {
    ...local,
    expandTilde: (s) => s,
    readConfig: () => ({ localOnlyAgents: ['w'], sandboxedAgents: ['w'] }),
    inferAgentProvider,
    hive: { root: () => null, enabled: () => true, registry: () => ({ agents: { w: { provider: 'codex' } } }), appendLog: (entry) => logs.push(entry) },
    renameHold,
    SDK_AGENT_SPAWN_REFUSAL: 'sdk-agent-refusal',
    spawnStallWatch: { refusedSpawn: (agentId, reason) => logs.push({ kind: 'spawn-refused', agentId, reason }) },
    isJailed: loadTs('src/main/agentJail.ts').isJailed,
    jailAvailable: () => true,
    spawnModelArg: (_p, args) => args[1],
    probeLocalEngine: async () => true,
    ptyManager: { isCommandAvailable: (command) => {
      assert.equal(command, 'claude');
      return false;
    } }
  }, ['logSpawnRefusal']);
  const opts = {
    id: 'pty-w', cwd: '/tmp', command: 'codex', args: ['resume', 'old-codex-id'], resume: true,
    hive: { id: 'w', name: 'Worker', cwd: '/tmp' }
  };
  assert.match((await launch({ ...opts, requireResume: true })).error, /local-only triage trial has ended/i);
  assert.match((await launch({ ...opts })).error, /clear this worker.s Local-only policy/i);
  assert.equal(logs.length, 2, 'each refused stale local-only launch is recorded');
  assert.ok(logs.every((entry) => entry.kind === 'spawn-refused' && /trial has ended/i.test(entry.reason)));
});

test('Boss startup is behaviorally refused and logged when explicit model selection is required', async () => {
  const logs = [];
  const launch = mainFunction('spawnAgentProcess', {
    expandTilde: (s) => s,
    readConfig: () => ({ godModelSelectionRequired: true }),
    hive: { root: () => null, appendLog: (entry) => logs.push(entry) },
    renameHold,
    SDK_AGENT_SPAWN_REFUSAL: 'sdk-agent-refusal',
    spawnStallWatch: { refusedSpawn: (agentId, reason) => logs.push({ kind: 'spawn-refused', agentId, reason }) }
  }, ['logSpawnRefusal']);
  const result = await launch({
    id: 'pty-boss', cwd: '/tmp', command: 'claude',
    hive: { id: 'boss', isGod: true, name: 'Boss', cwd: '/tmp' }
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /choose a supported model in AI Engines settings/i);
  assert.deepEqual(logs, [{ kind: 'spawn-refused', agentId: 'boss', reason: result.error }]);
});

test('an automatic spawn request bound to a hard card waits without repeated launches and chooses Sol after quota returns', async () => {
  const engineChoice = loadTs('src/main/engineChoice.ts');
  const { pickAgentEntry } = loadTs('src/main/tierPick.ts');
  const { providerPreset } = loadTs('src/shared/agentProvider.ts');
  const { engineOrderFor, isDifficulty } = loadTs('src/shared/difficulty.ts');
  const { applyReservations, parseReservations } = loadTs('src/shared/reservations.ts');
  const { buildWorkerLaunch } = loadTs('src/main/workerLaunch.ts');
  const readings = { [OPUS.model]: spent, [SOL.model]: spent };
  const { choose } = picker({ readings });
  const file = '/tmp/job.json';
  const logs = [];
  const launches = [];
  const archives = [];
  let reads = 0;
  let now = NOW;
  const processRequest = mainFunction('processSpawnRequest', {
    ...engineChoice,
    Date: class extends Date { static now() { return now; } },
    hardSpawnRetryAt: new Map(),
    spawnParking: { park: () => false, started: () => false, forget: () => {} },
    HARD_SPAWN_RETRY_MS: 60_000,
    readFileSync: () => {
      reads++;
      return JSON.stringify({ id: 'job', objective: 'do the hard card', cwd: '/tmp' });
    },
    liveWorkers: new Map(),
    expandTilde: (s) => s,
    existsSync: () => true,
    readConfig: () => ({}),
    nextOpenCard: (id) => {
      assert.equal(id, 'worker-job');
      return HARD;
    },
    cardWalkFields, engineOrderFor, isDifficulty, applyReservations, parseReservations, pickAgentEntry,
    spawnedForFromRequest: loadTs('src/shared/spawnedWorkers.ts').spawnedForFromRequest,
    spawnWorkerId: loadTs('src/shared/spawnedWorkers.ts').spawnWorkerId,
    noSonnetWork: loadTs('src/shared/noSonnet.ts').noSonnetWork,
    agyOn: loadTs('src/shared/noSonnet.ts').agyOn,
    parseModelTiers: loadTs('src/shared/modelTiers.ts').parseModelTiers,
    isWeakModel: () => false,
    agentWalk: () => choose().walk,
    engineReadings: () => readings,
    candidateFor: (e) => ({ label: e.model, engine: e.model }),
    exhaustedEngines: () => ({}),
    isExhausted: () => false,
    inferAgentProvider, providerPreset, buildWorkerLaunch,
    resolveNamedModel: (_provider, model) => ({ model }),
    isSafeCommandName: () => true,
    ptyManager: { isCommandAvailable: () => true },
    getBranch: async () => ({ current: 'main' }),
    integrationBroker: { running: () => false, revoke: () => {} },
    liveWebContents: () => null,
    spawnAgentCore: async (opts) => {
      launches.push(opts);
      return { ok: false, error: 'test stops before creating a PTY' };
    },
    hive: { appendLog: (row) => logs.push(row) },
    basename: path.basename,
    informGod: () => {},
    archiveRequest: (_file, status) => archives.push(status)
  });
  await processRequest(file);
  now += 10_000;
  await processRequest(file);
  assert.equal(reads, 1);
  assert.equal(logs.length, 1);
  assert.equal(launches.length, 0);
  assert.deepEqual(archives, []);
  delete readings[SOL.model];
  now += 50_000;
  await processRequest(file);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].provider, 'codex');
  assert.equal(launches[0].difficulty, 'hard');
  assert.ok(launches[0].args.includes(SOL.model));
});
