'use strict';

/**
 * Card 708: the env block of ~/.claude/settings.json overrides the process env a session was launched
 * with, so agents compacted at Lime's 183000 window instead of the one Camp configured. The --settings
 * env outranks both. These fail when a launch carries the window (or any CLAUDE_CODE_* value) only in
 * the process env. The SDK runner's path is covered in boss-compact-threshold-2394.test.cjs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { spawnWith, noop } = require('../test-support/spawn-agent-process.cjs');
const stubHiveGit = require('../test-support/stub-hive-git.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-settings-env-'));
const hives = [];
// A hive writes and commits behind its caller, so drain every one before removing the folder it writes into.
test.after(async () => {
  for (const hive of hives) await hive.flushCommits();
  fs.rmSync(userData, { recursive: true, force: true });
});
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { app: { getPath: () => userData }, Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { readConfig, setAgentAutoCompactAt } = loadTs('src/main/config.ts');
const { contextLaunch, compactAtLaunch, WORKER_SUBAGENT_MODEL, CLAUDE_AUTOCOMPACT_BUFFER_TOKENS } = loadTs('src/main/workerLaunch.ts');
const { withSettingsEnv, settingsEnvOf } = loadTs('src/main/launchSettingsEnv.ts');
const { creditsOnlyClaudeEnv } = loadTs('src/main/creditsOnly.ts');
const { compactAtFor } = loadTs('src/shared/bossLane.ts');
const { agentLabel, withAgentSessionName, withBossRemoteControl } = loadTs('src/main/agentSessionName.ts');
const { localSpawnArgs, localSpawnEnv } = loadTs('src/main/localEngine.ts');

const WINDOW = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const SUBAGENT = 'CLAUDE_CODE_SUBAGENT_MODEL';
const BOSS_BUDGET = 250_000;
const BOSS_RULE = { enabled: true, bossMinContextTokens: BOSS_BUDGET };
const windowOf = (compactAt) => String(compactAt + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS);

/** One launch through the real spawnAgentProcess: the args and env that reach the PTY, and the settings file they name. */
async function launch(meta, { rule, local, creditsOnly, env, provider = 'claude', resumeSessionId } = {}) {
  const home = fs.mkdtempSync(path.join(userData, 'home-'));
  const hive = stubHiveGit(new HiveManager(() => home));
  hives.push(hive);
  const spawned = [];
  const spawn = spawnWith({
    expandTilde: (s) => s,
    readConfig,
    isLocalOnlyAgent: () => local === true,
    localOnlyRecipe: () => ({ command: 'claude' }),
    localOnlyLaunchDecision: () => ({ ok: true }),
    isCreditsOnly: () => creditsOnly === true,
    creditsOnlyAnchors: () => ({}),
    creditsOnlySpawnCheck: () => ({ ok: true }),
    inferAgentProvider: () => provider,
    seedSessionTranscript: () => resumeSessionId !== undefined,
    providerPreset: () => ({}),
    LOCAL_ENTRY: { provider: 'claude' },
    isClaudeProvider: (p) => p === 'claude',
    argsWithAutoModeFlag: (a) => [...a],
    agentLabel,
    withAgentSessionName,
    withBossRemoteControl,
    nonInteractiveEnvForProvider: () => ({}),
    ensureClaudePermissionsAccepted: () => ({ trusted: true }),
    knowledge: { active: () => false, env: () => ({}) },
    memory: { active: () => false, env: () => ({}) },
    mergeRepos: () => ({}),
    integrations: { getSecret: () => 'test-key' },
    hive: new Proxy({
      enabled: () => true,
      registry: () => ({ agents: {} }),
      sessionCardOf: () => null,
      tasks: () => [],
      root: () => hive.root(),
      writeJson: (p, v) => hive.writeJson(p, v),
      ensureAgent: (m, o) => hive.ensureAgent(m, o)
    }, { get: (t, k) => (k in t ? t[k] : noop) }),
    contextRule: () => rule,
    compactAtFor,
    contextLaunch,
    localSpawnArgs,
    localSpawnEnv,
    creditsOnlyClaudeEnv,
    withSettingsEnv,
    ptyManager: { isCommandAvailable: () => true, spawn: (o) => { spawned.push(o); return { ok: true }; } }
  });
  await spawn({ id: meta.id, cwd: home, command: 'claude', args: [], env, hive: { ...meta, cwd: home }, resumeSessionId }, null);
  assert.equal(spawned.length, 1, 'the launch reached the PTY');
  const [opts] = spawned;
  // Only a Claude launch writes a --settings file; other engines return their args alone.
  const settings = opts.args.includes('--settings')
    ? JSON.parse(fs.readFileSync(opts.args[opts.args.indexOf('--settings') + 1], 'utf8'))
    : undefined;
  return { args: opts.args, env: opts.env, settings };
}

test('a worker launch carries the window and subagent model in its settings file, hooks kept', async () => {
  const { settings } = await launch({ id: 'w1', name: 'W' });
  assert.equal(settings.env[WINDOW], '250000');
  assert.equal(settings.env[SUBAGENT], WORKER_SUBAGENT_MODEL);
  assert.ok(settings.hooks, 'the hook settings survive the merge');
});

test('the Boss launch carries its budget window beside Code Mode off', async () => {
  const { settings } = await launch({ id: 'god', name: 'Boss', isGod: true }, { rule: BOSS_RULE });
  assert.equal(settings.env[WINDOW], windowOf(BOSS_BUDGET));
  assert.equal(settings.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, '0');
});

test('a per-agent point set in the Command Center is the value in the settings file, for a worker and the Boss', async () => {
  const point = 120_000;
  for (const meta of [{ id: 'w1', name: 'W' }, { id: 'god', name: 'Boss', isGod: true }]) {
    setAgentAutoCompactAt(meta.id, point);
    const { settings } = await launch(meta, { rule: BOSS_RULE });
    assert.equal(settings.env[WINDOW], windowOf(point), meta.id);
  }
});

test('a local launch keeps its local subagent model: the file never holds the worker default', async () => {
  const { env, settings } = await launch({ id: 'w1', name: 'W' }, { local: true });
  assert.notEqual(env[SUBAGENT], WORKER_SUBAGENT_MODEL);
  assert.equal(settings.env[SUBAGENT], env[SUBAGENT]);
});

test('every CLAUDE_CODE_* launch value is carried, credentials are not', () => {
  const env = { ...compactAtLaunch('claude', 80_000).env, CLAUDE_CODE_ENABLE_TELEMETRY: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9', CLAUDE_CODE_OAUTH_TOKEN: 's', ANTHROPIC_API_KEY: 's', PATH: '/bin' };
  assert.deepEqual(settingsEnvOf(env), { [WINDOW]: windowOf(80_000), CLAUDE_CODE_ENABLE_TELEMETRY: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9' });
});

test('a launch with no settings file gets an inline one, and inline settings are merged', () => {
  const never = () => assert.fail('nothing to write');
  const inline = withSettingsEnv(['--model', 'm', 'prompt'], { [WINDOW]: '250000' }, '/hive', never);
  assert.deepEqual(inline, ['--settings', JSON.stringify({ env: { [WINDOW]: '250000' } }), '--model', 'm', 'prompt']);
  const merged = withSettingsEnv(['--settings', '{"effortLevel":"high","env":{"A":"1"}}', 'p'], { [WINDOW]: '250000' }, '/hive', never);
  assert.deepEqual(JSON.parse(merged[1]), { effortLevel: 'high', env: { A: '1', [WINDOW]: '250000' } });
  assert.equal(merged[2], 'p');
});

test('a settings file outside the hive is never rewritten, and an env with nothing to carry changes nothing', () => {
  const never = () => assert.fail('wrote a file Camp does not own');
  const own = ['--settings', '/home/x/mine.json'];
  assert.deepEqual(withSettingsEnv(own, { [WINDOW]: '250000' }, '/hive', never), own);
  assert.deepEqual(withSettingsEnv(['p'], { PATH: '/bin' }, '/hive', never), ['p']);
});

test('the settings env is taken after the credits-only env: a dropped provider switch does not come back', async () => {
  const { env, settings } = await launch({ id: 'w2', name: 'W' }, { creditsOnly: true, env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
  assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(settings.env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(settings.env[WINDOW], '250000');
});

test('a launch leaves no git history behind to race the teardown', async () => {
  await launch({ id: 'w3', name: 'W' });
  const hive = hives.at(-1);
  assert.equal(fs.existsSync(path.join(hive.root(), '.git')), false);
  assert.deepEqual(hive.pendingCommits, []);
  assert.equal(hive.commitTimer, null);
  assert.equal(hive.committing, null);
});

// The spawn wiring (mainSpawn.ts, where withBossRemoteControl is applied): the real helpers, the real spawn body.
const countOf = (args, flag) => args.filter((a) => a === flag).length;
const valueOf = (args, flag) => args[args.indexOf(flag) + 1];

test('a fresh Boss launch starts Remote Control once, named for the Boss', async () => {
  const { args } = await launch({ id: 'god', name: 'Boss', isGod: true }, { rule: BOSS_RULE });
  assert.equal(countOf(args, '--remote-control'), 1);
  assert.equal(valueOf(args, '--remote-control'), 'Boss');
});

test('a resumed Boss launch keeps Remote Control, and the resume id is not read as its name', async () => {
  const { args } = await launch({ id: 'god', name: 'Boss', isGod: true }, { rule: BOSS_RULE, resumeSessionId: 'sid-1' });
  assert.equal(valueOf(args, '--resume'), 'sid-1');
  assert.equal(countOf(args, '--remote-control'), 1);
  assert.equal(valueOf(args, '--remote-control'), 'Boss');
});

test('a worker and Pichu launch carry no Remote Control flag', async () => {
  for (const meta of [{ id: 'w1', name: 'W' }, { id: 'pichu', name: 'Pichu', isGod: false }]) {
    const { args } = await launch(meta);
    assert.equal(args.includes('--remote-control'), false, meta.name);
  }
});

test('a Boss on a non-Claude engine carries no Claude Remote Control flag', async () => {
  const { args } = await launch({ id: 'god', name: 'Boss', isGod: true }, { provider: 'codex' });
  assert.equal(args.includes('--remote-control'), false);
});
