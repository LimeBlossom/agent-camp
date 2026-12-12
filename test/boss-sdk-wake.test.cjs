'use strict';

/**
 * The headless Boss wake (card 1904, from the 1853 back-score on 7ffd1d543):
 *  1. the Boss wake carries the Boss system prompt, not the worker one;
 *  2. a held Boss logs one row for the hold, not one per tick;
 *  3. a PTY Boss spawn in progress counts as a live Boss, so no headless wake starts beside it;
 *  4. the PTY Boss spawn path refuses a start while the headless Boss wake runs, enforced by the admission gate's type.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { sdkWakeRequestFor } = loadTs('src/main/bossWakeRequest.ts');
const { AgentSdkScheduler, bossSdkGateFor, bossSpawnHoldFor } = loadTs('src/main/agentSdkScheduler.ts');
const { admitSpawn, HeldStarts } = loadTs('src/main/spawnGate.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const BOSS = 'god-1';
const NOW = Date.parse('2026-12-05T15:30:00Z');

// ---- 1: the Boss wake carries the Boss system prompt -------------------------------------------------

test('a Boss wake request carries the Boss system prompt and its MCP servers', () => {
  const req = { agentId: BOSS, wake: 'start', cwd: '/c', prompt: 'p', boss: true };
  const out = sdkWakeRequestFor(req, {
    systemPrompt: (id) => (id === BOSS ? 'You are the Boss / orchestrator.' : undefined),
    mcpServers: () => ({ camp: { command: 'x' } })
  });
  assert.equal(out.systemPrompt, 'You are the Boss / orchestrator.');
  assert.deepEqual(out.mcpServers, { camp: { command: 'x' } });
});

test('a worker wake request keeps no system prompt, so the worker default stays', () => {
  const req = { agentId: 'w1', wake: 'start', cwd: '/c', prompt: 'p' };
  const out = sdkWakeRequestFor(req, { systemPrompt: () => 'Boss text', mcpServers: () => ({}) });
  assert.equal(out.systemPrompt, undefined);
  assert.equal(out.mcpServers, undefined);
});

test('the hive hands the headless Boss its own prompt, and no worker a Boss prompt', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-sdk-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: BOSS, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  assert.match(hive.bossSystemPrompt(BOSS) ?? "", /You are "Boss" \(god-1\)/);
  assert.equal(hive.bossSystemPrompt('w1'), undefined);
});

// ---- 2: one held row per hold ----------------------------------------------------------------------

function heldScheduler(logs, gate) {
  return new AgentSdkScheduler({
    enrolled: () => [],
    tasks: () => [{ id: 'card-1', assignee: BOSS, status: 'doing', kind: 'code', sendBacks: 0 }],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: async () => { throw new Error('a held Boss must not wake'); },
    bossSdk: () => gate,
    pane: () => {},
    log: (e) => logs.push(e),
    now: () => NOW
  });
}

test('a Boss held by a live PTY session logs one hold row across five ticks, not one per tick', async () => {
  const logs = [];
  const s = heldScheduler(logs, { id: BOSS, exhausted: false, ptyLive: true });
  for (let i = 0; i < 5; i++) await s.tick();
  const rows = logs.filter((e) => e.kind === 'agent-sdk-boss-held');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, 'pty-live');
});

test('a hold that clears and returns is logged again', async () => {
  const logs = [];
  const gate = { id: BOSS, exhausted: false, ptyLive: true };
  const s = heldScheduler(logs, gate);
  await s.tick();
  gate.ptyLive = false;
  gate.exhausted = false;
  await s.tick();
  await s.tick();
  assert.equal(logs.filter((e) => e.kind === 'agent-sdk-boss-held').length, 2);
});

// ---- 3: a PTY Boss spawn in progress is a live Boss ----------------------------------------------

test('an unregistered PTY Boss spawn in progress is a live Boss: a tick starts no headless wake', async () => {
  const logs = [];
  let woken = 0;
  const gate = bossSdkGateFor({ id: BOSS, exhausted: true, ptyLive: false, spawning: true });
  assert.equal(gate.ptyLive, true);
  const s = new AgentSdkScheduler({
    enrolled: () => [],
    tasks: () => [{ id: 'card-1', assignee: BOSS, status: 'doing', kind: 'code', sendBacks: 0 }],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: async () => { woken += 1; return { ok: true }; },
    bossSdk: () => gate,
    pane: () => {},
    log: (e) => logs.push(e),
    now: () => NOW
  });
  await s.tick();
  await s.tick();
  assert.equal(woken, 0);
});

test('with no PTY spawn and no session, an exhausted Boss gets its headless wake', () => {
  assert.equal(bossSdkGateFor({ id: BOSS, exhausted: true, ptyLive: false, spawning: false }).ptyLive, false);
});

// ---- 4: the PTY Boss spawn is refused by the admission gate while the headless Boss runs ----------

test('admitSpawn refuses a PTY Boss start while the headless Boss wake runs, and tracks nothing', () => {
  let began = 0;
  const held = new HeldStarts();
  const hold = bossSpawnHoldFor(BOSS, (id) => id === BOSS);
  const refused = admitSpawn({ id: BOSS, hive: { id: BOSS } }, null, {
    state: () => null,
    hasMail: () => false,
    cards: () => [],
    begin: () => { began += 1; return () => {}; },
    held,
    bossHold: hold
  });
  assert.match(refused.error ?? '', /Boss headless SDK wake/);
  assert.equal(began, 0);
});

test('admitSpawn lets a worker start and a Boss start with no headless wake running', () => {
  const hold = bossSpawnHoldFor(BOSS, () => false);
  const deps = { state: () => null, hasMail: () => false, cards: () => [], begin: () => () => {}, held: new HeldStarts(), bossHold: hold };
  assert.ok(admitSpawn({ id: BOSS, hive: { id: BOSS } }, null, deps).release);
  assert.ok(admitSpawn({ id: 'w1', hive: { id: 'w1' } }, null, { ...deps, bossHold: bossSpawnHoldFor(BOSS, (id) => id === BOSS) }).release);
});
