'use strict';
/** Review rework on camp-sdk-boss-fallback (god, 2026-12-05) + finding 4 test-gap fixes:
 *  - the live gate decides through the ladder function, not a walk check of its own;
 *  - the fallback is opt-in by the ladder, and an agent-sdk entry is never a PTY rung;
 *  - a PTY Boss spawn is held while the SDK Boss runs;
 *  - the Boss reads as a headless row with its terminal input off while its wake runs;
 *  - runAgentSdkBeat / scheduler tick wakes an exhausted Boss even when agentSdkAgents is empty;
 *  - the SDK runner passes allowedTools including mcp__camp__* when mcpServers carries camp. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { bossFallbackState } = loadTs('src/main/engineChoice.ts');
const { AgentSdkScheduler, bossPtySpawnHold, bossSdkGateFor } = loadTs('src/main/agentSdkScheduler.ts');
const { sdkAgentView, sdkStateSnapshot, sdkEnrolledFor, bossHeadless } = loadTs('src/shared/sdkAgentView.ts');

const REPO = path.resolve(__dirname, '..');
const RUNNER = path.join(REPO, 'resources', 'agent-sdk-worker-runner.mjs');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

const all = () => true;
const BOSS = 'god';

// ---- 1-2: the live gate and the ladder opt-in ------------------------------------------------------------------

test('bossSdkGateFor merges live PTY and in-flight PTY spawn into ptyLive for the ladder gate', () => {
  assert.equal(bossSdkGateFor({ id: BOSS, exhausted: true, ptyLive: false, spawning: false }).ptyLive, false);
  assert.equal(bossSdkGateFor({ id: BOSS, exhausted: true, ptyLive: false, spawning: true }).ptyLive, true);
  assert.equal(bossSdkGateFor({ id: BOSS, exhausted: true, ptyLive: true, spawning: false }).ptyLive, true);
});

test('the Boss falls back only once every PTY rung of a ladder that lists agent-sdk is unusable', () => {
  assert.equal(bossFallbackState({ ladder: ['claude', 'agent-sdk'], usable: new Set(), installed: all }).exhausted, true);
  assert.equal(bossFallbackState({ ladder: ['claude', 'agent-sdk'], usable: new Set(['claude']), installed: all }).exhausted, false,
    'a usable PTY rung keeps the Boss on PTY');
});

test('a ladder that does not list agent-sdk never reports exhausted, even with no PTY rung usable', () => {
  assert.equal(bossFallbackState({ ladder: ['claude', 'codex'], usable: new Set(), installed: all }).exhausted, false);
});

// ---- 2b: an agent-sdk entry is never a PTY rung -----------------------------------------------------------------

test('an agent-sdk entry is not counted as a usable PTY rung', () => {
  assert.equal(bossFallbackState({ ladder: ['claude', 'agent-sdk'], usable: new Set(['agent-sdk']), installed: all }).exhausted, true,
    'claude is unusable, so the SDK rung is the only way out, and agent-sdk being usable does not keep the Boss on PTY');
  assert.equal(bossFallbackState({ ladder: ['agent-sdk'], usable: new Set(['agent-sdk']), installed: all }).exhausted, false,
    'an SDK-only ladder has no PTY rung to fall back from');
});

// ---- 3: a PTY Boss spawn is held while the SDK Boss wake runs ---------------------------------------------------

test('a PTY Boss spawn is held while the SDK Boss wake runs, and nothing else is held', () => {
  assert.equal(typeof bossPtySpawnHold, 'function');
  assert.ok(bossPtySpawnHold({ isBoss: true, sdkBossRunning: true }), 'a Boss spawn is held with a reason');
  assert.equal(bossPtySpawnHold({ isBoss: true, sdkBossRunning: false }), null);
  assert.equal(bossPtySpawnHold({ isBoss: false, sdkBossRunning: true }), null, 'a worker spawn is not held by the Boss wake');
});

// ---- 4: the headless Boss row ----------------------------------------------------------------------------------

test('the SDK snapshot lists the Boss while its headless wake runs, though it is not enrolled', () => {
  assert.deepEqual(sdkEnrolledFor(['squirtle'], BOSS, true), ['squirtle', BOSS]);
  assert.deepEqual(sdkEnrolledFor(['squirtle'], BOSS, false), ['squirtle']);
  assert.deepEqual(sdkEnrolledFor(['squirtle'], undefined, true), ['squirtle']);
});

test('the Boss reads as a headless row, with its terminal input off, only while its wake runs', () => {
  const running = sdkStateSnapshot(sdkEnrolledFor([], BOSS, true), { isRunning: () => true, lastStreamAt: () => 1, queuedMessageIds: () => [] }, 2);
  const idle = sdkStateSnapshot(sdkEnrolledFor([], BOSS, false), { isRunning: () => false, lastStreamAt: () => null, queuedMessageIds: () => [] }, 2);
  assert.equal(bossHeadless(true, sdkAgentView(BOSS, running)), true);
  assert.equal(bossHeadless(true, sdkAgentView(BOSS, idle)), false);
  assert.equal(bossHeadless(false, sdkAgentView('squirtle', running)), false, 'a worker is never the headless Boss');
});

test('the desktop strip and Command Center wire bossHeadless and bossHeadlessTitle', () => {
  assert.match(read('src/renderer/src/components/CommandCenterPanel.tsx'), /bossHeadlessTitle/);
  assert.match(read('src/renderer/src/components/CommandCenterPanel.tsx'), /bossHeadless\(/);
  assert.match(read('src/renderer/src/components/AgentStrip.tsx'), /bossHeadlessTitle/);
});

test('index.ts publishes the Boss into the SDK state snapshot while its wake runs', () => {
  const src = indexSource();
  assert.equal((src.match(/sdkStateSnapshot\(sdkEnrolledNow\(\)/g) || []).length, 2, 'both snapshot sites use the enrolled list that counts the Boss');
  assert.match(src, /sdkEnrolledFor\(readConfig\(\)\.agentSdkAgents \?\? \[\], godId \?\? undefined, /, 'the enrolled list adds the Boss while its wake runs');
});

// ---- 5: scheduler beat with empty agentSdkAgents + runner allowedTools ------------------------------------------

test('runAgentSdkBeat (scheduler tick) wakes an exhausted Boss even when agentSdkAgents is empty', async () => {
  let now = 1_000_000;
  const wakes = [];
  let gate = { id: BOSS, exhausted: true, ptyLive: false };
  const scheduler = new AgentSdkScheduler({
    enrolled: () => [],
    cwdOf: () => '/fake-worktree',
    tasks: () => [{ id: 'card-1', assignee: BOSS, status: 'todo', kind: 'code' }],
    inbox: () => [],
    prompt: () => 'fake prompt',
    wake: async (req) => { wakes.push(req); return { ok: true, exit: 'done', text: '', turns: 1, costUsd: 0.01, resumed: false, dormant: false }; },
    pane: () => {},
    log: () => {},
    now: () => now,
    loadCompletedWork: () => undefined,
    saveCompletedWork: () => {},
    bossSdk: () => gate
  });
  gate = { id: BOSS, exhausted: false, ptyLive: false };
  now += 15_000;
  assert.deepEqual(await scheduler.tick(), [], 'unexhausted Boss is not woken when agentSdkAgents is empty');
  gate = { id: BOSS, exhausted: true, ptyLive: false };
  now += 15_000;
  assert.deepEqual(await scheduler.tick(), [BOSS], 'exhausted Boss is woken even with empty agentSdkAgents');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].boss, true);
});

test('SDK runner passes allowedTools including mcp__camp__* for a Boss wake with camp mcpServers, and omits it for a worker', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-sdk-allowed-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sdkDir = path.join(base, 'sdk');
  const pkg = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"h"}');
  const bossCapFile = path.join(base, 'captured-boss.json');
  const workerCapFile = path.join(base, 'captured-worker.json');
  fs.writeFileSync(path.join(pkg, 'index.js'), `
    import { writeFileSync } from 'node:fs';
    export async function* query({ options }) {
      writeFileSync(process.env.CAMP_TEST_CAPTURE, JSON.stringify({ allowedTools: options.allowedTools }));
      yield { type: 'result', subtype: 'success', result: 'ok', num_turns: 1, total_cost_usd: 0.01 };
    }
  `);
  const cwd = path.join(base, 'cwd');
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(cwd, { recursive: true });

  const bossPayload = path.join(base, 'boss.json');
  fs.writeFileSync(bossPayload, JSON.stringify({
    agentId: BOSS, wake: 'inbox', cwd, homeDir, prompt: 'boss wake',
    mcpServers: { camp: { command: 'node', args: ['camp-mcp.js'] } }
  }));
  const r1 = spawnSync(process.execPath, [RUNNER, bossPayload, sdkDir], {
    env: { ...process.env, CAMP_CONSOLE_KEY: 'sk-ant-test-key', CAMP_TEST_CAPTURE: bossCapFile }, encoding: 'utf8'
  });
  assert.equal(r1.status, 0, r1.stderr);
  const bossCap = JSON.parse(fs.readFileSync(bossCapFile, 'utf8'));
  assert.ok(Array.isArray(bossCap.allowedTools), 'Boss wake passes allowedTools');
  assert.ok(bossCap.allowedTools.includes('mcp__camp__*'), 'Boss wake gets mcp__camp__* in allowedTools');

  const workerPayload = path.join(base, 'worker.json');
  fs.writeFileSync(workerPayload, JSON.stringify({
    agentId: 'squirtle', wake: 'todo', cwd, homeDir, prompt: 'worker wake'
  }));
  const r2 = spawnSync(process.execPath, [RUNNER, workerPayload, sdkDir], {
    env: { ...process.env, CAMP_CONSOLE_KEY: 'sk-ant-test-key', CAMP_TEST_CAPTURE: workerCapFile }, encoding: 'utf8'
  });
  assert.equal(r2.status, 0, r2.stderr);
  const workerCap = JSON.parse(fs.readFileSync(workerCapFile, 'utf8'));
  assert.ok(Array.isArray(workerCap.allowedTools), 'worker wake passes allowedTools');
  assert.ok(!workerCap.allowedTools.includes('mcp__camp__*'), 'worker wake does not get mcp__camp__*');
});

// ---- review fallout: behavioural wiring checks (replace the deleted source-regex guards) ----------------------------

test('bossSdkGateOf (the gate index.ts delegates to) runs through the ladder and merges live and spawning PTY', () => {
  const { bossSdkGateOf } = loadTs('src/main/agentSdkScheduler.ts');
  const base = { id: BOSS, installed: all, usable: new Set(), ptyLive: false, spawning: false };
  assert.deepEqual(bossSdkGateOf({ ...base, ladder: ['claude', 'agent-sdk'] }), { id: BOSS, exhausted: true, ptyLive: false });
  assert.equal(bossSdkGateOf({ ...base, ladder: ['claude', 'codex'] }).exhausted, false, 'ladder without agent-sdk never falls back');
  assert.equal(bossSdkGateOf({ ...base, ladder: ['claude', 'agent-sdk'], usable: new Set(['claude']) }).exhausted, false);
  assert.equal(bossSdkGateOf({ ...base, ladder: ['claude', 'agent-sdk'], spawning: true }).ptyLive, true);
});

test('phoneSnapshot lists the Boss as a headless row while its SDK wake runs, though it has no PTY', () => {
  const { phoneSnapshot } = loadTs('src/main/phone.ts');
  const boss = { id: BOSS, name: 'Pikachu', isGod: true, character: 'pikachu' };
  const wake = { running: true, lastStreamAt: Date.now(), queuedMessageIds: [], stalled: false };
  const snap = phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [boss] }), tasks: () => ({ tasks: [] }), patchTask: () => false,
    sendToGod: () => {}, enqueue: () => false, sdk: () => ({ enrolled: [BOSS], wakes: { [BOSS]: wake } })
  }, 'build');
  const row = snap.agents.find((a) => a.id === BOSS);
  assert.ok(row, 'Boss is listed');
  assert.equal(row.headless, true);
  assert.equal(row.isGod, true);
});

test('a held Boss spawn keeps held:true through the gate result and settlePooledSpawn, and writes no spawn-refusal row', async () => {
  const { admitSpawn, HeldStarts } = loadTs('src/main/spawnGate.ts');
  const { refusedGateResult, spawnRefusalReason } = loadTs('src/main/spawnGateResult.ts');
  const { settlePooledSpawn, PoolWakeRetry } = loadTs('src/main/poolWakeRetry.ts');
  const { bossSpawnHoldFor } = loadTs('src/main/agentSdkScheduler.ts');
  const logs = [];
  const opts = { id: 'pty-god', hive: { id: BOSS, isGod: true } };
  const gate = admitSpawn(opts, null, {
    state: () => null, hasMail: () => false, cards: () => [], begin: () => () => {}, held: new HeldStarts(),
    bossHold: bossSpawnHoldFor(BOSS, (id) => id === BOSS)
  });
  assert.equal(gate.release, undefined);
  const res = await settlePooledSpawn(new PoolWakeRetry({ now: () => 0, retry() {}, hasSession: () => false, releaseClaim: () => true }), opts, async () => refusedGateResult(gate, BOSS, BOSS, (r) => logs.push(r)));
  assert.equal(res.ok, false);
  assert.equal(res.held, true, 'held reaches the caller');
  assert.deepEqual(logs.map((l) => l.kind), ['boss-pty-held']);
  assert.equal(spawnRefusalReason(res), null, 'a held result writes no spawn-refusal row');
  assert.equal(spawnRefusalReason({ ok: false, error: 'binary missing' }), 'binary missing');
  assert.equal(spawnRefusalReason({ ok: false }), 'refused');
});
