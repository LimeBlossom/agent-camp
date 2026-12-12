'use strict';
/** Pikachu (the Boss) falls back to a headless Agent SDK wake once every PTY rung of its ladder is exhausted or refused.
 *  Contract under test:
 *  - engineChoice: chooseBossEngine takes the PTY rungs first and 'agent-sdk' only after every one of them is blocked.
 *    chooseSpawnEngine still refuses agent-sdk for anyone (camp-agent-sdk-hardening pins that).
 *  - agentSdkWorker: a request carrying boss + mcpServers + systemPrompt reaches the runner payload; a worker's does not
 *    carry mcpServers; a Boss wake is metered through the same credits-ledger budget as a worker wake.
 *  - agentSdkScheduler: deps.bossSdk() reports { id, exhausted, ptyLive }. The Boss is woken only when exhausted and no PTY
 *    Boss session is live, as the Boss (boss: true on the wake and the pick), even when not enrolled in agentSdkAgents.
 *  - sdkAgentView: the headless Boss row reads as an SDK row while its wake runs; en.json names it headless. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { chooseBossEngine, chooseSpawnEngine } = loadTs('src/main/engineChoice.ts');
const { buildAgentSdkPayload, AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { sdkAgentView, sdkStateSnapshot } = loadTs('src/shared/sdkAgentView.ts');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const BOSS = 'god';
const CAMP_MCP = { camp: { command: 'electron', args: ['campMcpServer.js'], env: { CAMP_BOSS_ID: BOSS } } };
const BOSS_PROMPT = 'You are the Boss (Pikachu).';
const all = () => true;
const noneRefused = () => false;

// ---- engine ladder ---------------------------------------------------------------------------------------------

test('the Boss ladder takes a PTY rung before the Agent SDK rung', () => {
  const pick = chooseBossEngine(['claude', 'agent-sdk'], {}, all, noneRefused);
  assert.equal(pick.choice.engine.id, 'claude');
  assert.equal(pick.sdkFallback, false);
});

test('the Agent SDK rung is taken only once every PTY rung is refused', () => {
  const pick = chooseBossEngine(['claude', 'agent-sdk'], {}, all, (e) => e.id === 'claude');
  assert.equal(pick.choice.engine.id, 'agent-sdk');
  assert.equal(pick.sdkFallback, true);
});

test('an Agent SDK rung listed first still waits behind the PTY rungs', () => {
  const pick = chooseBossEngine(['agent-sdk', 'claude'], {}, all, noneRefused);
  assert.equal(pick.choice.engine.id, 'claude');
  assert.equal(pick.sdkFallback, false);
});

test('a Boss ladder with no PTY rung has nothing to fall back from, so it is an error', () => {
  const pick = chooseBossEngine(['agent-sdk'], {}, all, noneRefused);
  assert.ok('error' in pick, 'no choice without a PTY rung');
  assert.match(pick.error, /agent-sdk/);
});

test('an Agent SDK rung is still refused as a PTY spawn engine for workers', () => {
  const pick = chooseSpawnEngine(['agent-sdk', 'claude'], {}, all, noneRefused);
  assert.equal(pick.choice.engine.id, 'claude');
});

// ---- headless wake payload and budget --------------------------------------------------------------------------

const bossReq = (over = {}) => ({
  agentId: BOSS, wake: 'inbox', cwd: os.tmpdir(), prompt: 'p', systemPrompt: BOSS_PROMPT, boss: true, mcpServers: CAMP_MCP, ...over
});

test('a Boss wake carries the Boss prompt and the camp MCP config to the runner payload', () => {
  const payload = buildAgentSdkPayload(bossReq(), { homeDir: '/h' });
  assert.equal(payload.systemPrompt, BOSS_PROMPT);
  assert.deepEqual(payload.mcpServers, CAMP_MCP);
});

test('a worker wake carries no MCP config, so the worker tool set is unchanged', () => {
  const payload = buildAgentSdkPayload({ agentId: 'squirtle', wake: 'todo', cwd: os.tmpdir(), prompt: 'p' }, { homeDir: '/h' });
  assert.equal('mcpServers' in payload, false);
});

test('a Boss wake is metered like a worker wake: the credit estimate gates nothing, only a missing Console key refuses', async () => {
  const ran = [];
  const engineWith = (hasKey) => new AgentSdkWorkerEngine({
    hasKey: () => hasKey,
    runnerScript: () => 'r', sdkDir: () => 'd', agentHome: () => 'h', scratchRoot: () => os.tmpdir(),
    runCamp: async (...args) => { ran.push(args); return { ok: true, stdout: '' }; },
    writePayload: () => {}, removePayload: () => {}, getSession: () => undefined, recordSession: () => {}, pane: () => {}, log: () => {}
  });
  const refused = await engineWith(false).wake(bossReq());
  assert.equal(refused.exit, 'refused', 'no Console key: the Boss wake is refused before any spend');
  assert.equal(ran.length, 0, 'nothing ran without a key');
  const res = await engineWith(true).wake(bossReq());
  assert.notEqual(res.exit, 'refused', 'with a key the Boss wake runs, as a worker wake does');
  assert.equal(ran.length, 1, 'the runner ran');
});

// ---- scheduler gate -------------------------------------------------------------------------------------------

const BEAT_MS = 15_000;
const SUCCESS = { ok: true, exit: 'done', text: '', turns: 4, costUsd: 0.1, resumed: false, dormant: false };
const bossCard = { id: 'camp-sdk-boss-fallback', assignee: BOSS, status: 'todo', kind: 'code' };

function fixture({ enrolled = [], gate, card = bossCard } = {}) {
  let now = 1_000_000;
  const tasks = [{ ...card }];
  const wakes = [];
  const picks = [];
  const logs = [];
  const scheduler = new AgentSdkScheduler({
    enrolled: () => enrolled,
    cwdOf: () => '/fake-worktree',
    tasks: () => tasks,
    inbox: () => [],
    prompt: (_id, pick) => { picks.push(pick); return 'fake prompt'; },
    wake: async (req) => { wakes.push(req); return SUCCESS; },
    pane: () => {},
    log: (event) => logs.push(event),
    now: () => now,
    loadCompletedWork: () => undefined,
    saveCompletedWork: () => {},
    bossSdk: gate ? () => gate : undefined
  });
  const beat = () => { now += BEAT_MS; return scheduler.tick(); };
  return { tasks, wakes, picks, logs, beat };
}

test('the Boss is not woken while a PTY Boss session is live', async () => {
  const r = fixture({ gate: { id: BOSS, exhausted: true, ptyLive: true } });
  assert.deepEqual(await r.beat(), []);
  assert.equal(r.wakes.length, 0);
  assert.ok(r.logs.some((e) => e.kind === 'agent-sdk-boss-held' && e.reason === 'pty-live'), 'the hold is logged with its reason');
});

test('the Boss is not woken while a PTY engine is still free', async () => {
  const r = fixture({ gate: { id: BOSS, exhausted: false, ptyLive: false } });
  assert.deepEqual(await r.beat(), []);
  assert.equal(r.wakes.length, 0);
});

test('an exhausted Boss with no PTY session is woken headless as the Boss, though not enrolled in agentSdkAgents', async () => {
  const r = fixture({ enrolled: [], gate: { id: BOSS, exhausted: true, ptyLive: false } });
  assert.deepEqual(await r.beat(), [BOSS]);
  assert.equal(r.wakes[0].agentId, BOSS);
  assert.equal(r.wakes[0].boss, true);
  assert.equal(r.picks[0].boss, true, 'the Boss prompt is built from a Boss pick');
});

test('a worker wake is not marked as a Boss wake', async () => {
  const r = fixture({ enrolled: ['squirtle'], gate: { id: BOSS, exhausted: false, ptyLive: false }, card: { ...bossCard, assignee: 'squirtle' } });
  assert.deepEqual(await r.beat(), ['squirtle']);
  assert.equal(r.wakes[0].boss, undefined);
  assert.equal(r.picks[0].boss, undefined);
});

test('once a PTY engine frees up, the next tick sends the Boss back to PTY rather than waking it headless', async () => {
  const gate = { id: BOSS, exhausted: true, ptyLive: false };
  const r = fixture({ gate });
  assert.deepEqual(await r.beat(), [BOSS]);
  gate.exhausted = false;
  r.tasks[0] = { ...bossCard, status: 'doing' };
  assert.deepEqual(await r.beat(), [], 'no SDK wake while a PTY rung is free');
});

// ---- headless row ---------------------------------------------------------------------------------------------

test('the Boss reads as a headless SDK row while its SDK wake runs', () => {
  const snap = sdkStateSnapshot([BOSS], { isRunning: () => true, lastStreamAt: () => 1, queuedMessageIds: () => [] }, 2);
  assert.deepEqual(sdkAgentView(BOSS, snap), { isSdk: true, status: 'working', stalled: false, queued: 0 });
});

test('en.json names the headless Boss row', () => {
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'));
  assert.match(en.sdkAgent.bossHeadlessTitle ?? '', /headless/i);
});
