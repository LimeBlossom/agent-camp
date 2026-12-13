'use strict';

/**
 * Boss-only clear_pin MCP tool: clears an agent's persisted model pin in both
 * the in-memory state and roster.json (plus godPin in config for the Boss),
 * refuses non-Boss callers and unknown agents, reports a clear no-op when not
 * pinned, and logs every action to log.jsonl.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { CAMP_MCP_TOOLS, handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { RosterStore } = loadTs('src/main/roster.ts');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');

const ROOT = path.join(__dirname, '..');

function mcpFloor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-clear-pin-mcp-'));
  t.after(() => rmTree(root));
  const agents = {
    chief: { id: 'chief', name: 'Boss', isGod: true },
    worker: { id: 'worker', name: 'Worker', isGod: false }
  };
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ godId: 'chief', agents }));
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(outboxDir);
  const call = (args, agentId = 'chief') =>
    handleCampMcpCall('clear_pin', args, { hiveRoot: root, agentId, outboxDir });
  const queued = () =>
    fs.readdirSync(outboxDir).map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8')));
  return { call, queued };
}

test('clear_pin MCP tool schema requires agentId and accepts optional reason', () => {
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'clear_pin');
  assert.ok(tool, 'CAMP_MCP_TOOLS must expose clear_pin');
  assert.deepEqual(tool.inputSchema.required, ['agentId']);
  assert.equal(tool.inputSchema.properties.agentId.type, 'string');
  assert.equal(tool.inputSchema.properties.reason.type, 'string');
});

test('clear_pin MCP tool queues clear-pin for a worker or for the Boss itself', (t) => {
  const { call, queued } = mcpFloor(t);

  const r1 = call({ agentId: 'worker', reason: 'return to tier walk' });
  assert.notEqual(r1.isError, true, r1.content[0].text);
  const r2 = call({ agentId: 'chief' });
  assert.notEqual(r2.isError, true, r2.content[0].text);

  const msgs = queued().map(({ receiptId, ...m }) => (assert.match(receiptId, /^edit-/), m));
  assert.equal(msgs.length, 2);
  assert.deepEqual(msgs[0], {
    to: 'harness',
    act: 'clear-pin',
    body: { agentId: 'worker', reason: 'return to tier walk' }
  });
  assert.deepEqual(msgs[1], {
    to: 'harness',
    act: 'clear-pin',
    body: { agentId: 'chief' }
  });
});

for (const [label, args, caller, error] of [
  ['non-boss caller', { agentId: 'worker' }, 'worker', /boss|forbidden|only/i],
  ['unknown agent', { agentId: 'ghost' }, 'chief', /unknown|not found/i],
  ['empty agentId', { agentId: '  ' }, 'chief', /agent|invalid/i],
  ['path escape agentId', { agentId: '../worker' }, 'chief', /agent|invalid/i]
]) {
  test(`clear_pin MCP tool refuses ${label} without queuing`, (t) => {
    const { call, queued } = mcpFloor(t);
    const res = call(args, caller);
    assert.equal(res.isError, true);
    assert.doesNotMatch(res.content[0].text, /unknown tool/i, 'refusal must come from clear_pin validation');
    assert.match(res.content[0].text, error);
    assert.deepEqual(queued(), []);
  });
}

async function routerRig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-clear-pin-route-'));
  t.after(() => rmTree(home));

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'boss', name: 'Pikachu', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker', name: 'Bulbasaur', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'unpinned', name: 'Squirtle', provider: 'claude', cwd: home });

  const workerPin = { provider: 'codex', model: 'gpt-5.4' };
  const bossPin = { provider: 'claude', model: 'claude-opus-4-8' };
  const cfg = { godPin: bossPin };

  const roster = new RosterStore(() => home);
  roster.write({
    version: 1,
    savedAt: new Date().toISOString(),
    agents: [
      { id: 'boss', name: 'Pikachu', isGod: true, provider: 'claude', model: 'claude-opus-4-8', pin: bossPin },
      { id: 'worker', name: 'Bulbasaur', provider: 'codex', model: 'gpt-5.4', pin: workerPin },
      { id: 'unpinned', name: 'Squirtle', provider: 'claude', model: 'claude-sonnet-4-6' }
    ],
    archived: [],
    restorable: [],
    queues: {},
    selectedId: null
  }, { fromMain: true });

  const switcher = createModelSwitcher({
    now: () => Date.now(),
    agent: (id) => ({ id, name: id, isGod: id === 'boss', current: { provider: 'claude' }, walk: [], live: false }),
    quiet: () => true,
    closing: () => false,
    choices: () => [workerPin, bossPin],
    persistPin: () => {},
    persistEngine: () => {},
    restart: async () => true,
    ledger: () => {}
  });
  await switcher.switchAgentModel('worker', workerPin, 'phone');
  await switcher.switchAgentModel('boss', bossPin, 'phone', { confirmBoss: true });

  let hookCalls = 0;
  assert.equal(typeof hive.setClearPinHook, 'function', 'HiveManager must expose setClearPinHook');
  hive.setClearPinHook((_sender, req) => {
    hookCalls++;
    const snap = roster.read();
    const all = [...(snap?.agents ?? []), ...(snap?.restorable ?? [])];
    const row = all.find((a) => a && a.id === req.agentId);
    if (!row) return { ok: false, error: `unknown agent "${req.agentId}"` };
    const isGod = row.isGod === true || req.agentId === 'boss';
    const currentPin = (isGod ? cfg.godPin : row.pin) ?? switcher.pinnedEntry(req.agentId, () => true) ?? null;
    if (!currentPin) return { ok: true, cleared: false };
    switcher.clearPin(req.agentId);
    if (isGod) delete cfg.godPin;
    roster.patchAgents([{ id: req.agentId, patch: { pin: undefined } }]);
    return { ok: true, cleared: true, previousPin: currentPin };
  });

  const root = path.join(home, 'hive');
  const send = (from, body) => {
    const file = `${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    fs.writeFileSync(
      path.join(root, 'agents', from, 'outbox', file),
      JSON.stringify({ to: 'harness', act: 'clear-pin', body }),
      'utf8'
    );
    return hive.routeOnce();
  };
  const inbox = (id) =>
    fs.readdirSync(path.join(root, 'agents', id, 'inbox'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(root, 'agents', id, 'inbox', f), 'utf8')));
  const logEvents = () => {
    hive.flushWritesSync();
    const p = path.join(root, 'log.jsonl');
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  return { hive, roster, switcher, cfg, send, inbox, logEvents, getHookCalls: () => hookCalls };
}

test('router clears worker pin in memory and roster.json, and clears godPin for Boss, logging to log.jsonl', async (t) => {
  const { roster, switcher, cfg, send, inbox, logEvents } = await routerRig(t);

  // Clear worker pin
  send('boss', { agentId: 'worker', reason: 'stuck on old pin' });
  assert.equal(switcher.pinnedEntry('worker', () => true), null, 'in-memory worker pin must be cleared');
  const workerRow = roster.read().agents.find((a) => a.id === 'worker');
  assert.equal(workerRow.pin, undefined, 'persisted worker pin in roster.json must be cleared');

  // Clear Boss pin (godPin in config + roster.json + in-memory)
  send('boss', { agentId: 'boss', reason: 'unpin boss' });
  assert.equal(switcher.pinnedEntry('boss', () => true), null, 'in-memory boss pin must be cleared');
  assert.equal(cfg.godPin, undefined, 'godPin in config must be cleared');
  const bossRow = roster.read().agents.find((a) => a.id === 'boss');
  assert.equal(bossRow.pin, undefined, 'persisted boss pin in roster.json must be cleared');

  // Boss received confirmation messages
  const bossMail = inbox('boss');
  assert.ok(bossMail.some((m) => /clear-pin/i.test(m.subject) && /worker/.test(m.subject)), 'Boss mailed on worker pin clear');
  assert.ok(bossMail.some((m) => /clear-pin/i.test(m.subject) && /boss/.test(m.subject)), 'Boss mailed on boss pin clear');

  // Both clears logged to log.jsonl
  const logs = logEvents().filter((e) => e.kind === 'clear-pin');
  assert.equal(logs.length, 2);
  assert.equal(logs[0].agentId, 'worker');
  assert.equal(logs[0].ok, true);
  assert.equal(logs[0].cleared, true);
  assert.equal(logs[0].reason, 'stuck on old pin');
  assert.equal(logs[1].agentId, 'boss');
  assert.equal(logs[1].ok, true);
  assert.equal(logs[1].cleared, true);
});

test('router reports a clear no-op when agent is not pinned, and refuses unknown agents and non-boss callers', async (t) => {
  const { roster, switcher, send, inbox, logEvents, getHookCalls } = await routerRig(t);

  // 1. Non-boss caller refused without touching anything
  send('worker', { agentId: 'worker' });
  assert.equal(getHookCalls(), 0, 'non-boss caller must not reach hook');
  assert.ok(switcher.pinnedEntry('worker', () => true), 'worker pin must remain intact');
  assert.ok(roster.read().agents.find((a) => a.id === 'worker').pin, 'roster.json pin must remain intact');
  assert.ok(inbox('worker').some((m) => /refused/i.test(m.subject)), 'worker mailed refusal');

  // 2. Unknown agent refused
  send('boss', { agentId: 'ghost' });
  assert.equal(getHookCalls(), 0, 'unknown agent must be refused before hook');
  assert.ok(inbox('boss').some((m) => /refused/i.test(m.subject) && /unknown|not found/i.test(`${m.subject} ${m.body}`)));

  // 3. Known agent that is not pinned -> clear no-op
  send('boss', { agentId: 'unpinned' });
  assert.equal(getHookCalls(), 1);
  assert.ok(
    inbox('boss').some((m) => /clear-pin/i.test(m.subject) && /no pin|not pinned|no-op/i.test(`${m.subject} ${m.body}`)),
    'Boss must receive a clear no-op/info message when agent is not pinned'
  );

  // All three logged to log.jsonl
  const logs = logEvents().filter((e) => e.kind === 'clear-pin');
  assert.equal(logs.length, 3);
  assert.equal(logs[0].from, 'worker');
  assert.equal(logs[0].ok, false);
  assert.equal(logs[1].from, 'boss');
  assert.equal(logs[1].ok, false);
  assert.equal(logs[2].from, 'boss');
  assert.equal(logs[2].agentId, 'unpinned');
  assert.equal(logs[2].ok, true);
  assert.equal(logs[2].cleared, false);
});

test('src/main/index.ts wires hive.setClearPinHook through the same clearAgentPin path as /api/clear-pin', () => {
  const src = indexSource();
  assert.match(src, /hive\.setClearPinHook\(/, 'index.ts must register hive.setClearPinHook');
  const hookCall = src.slice(src.indexOf('hive.setClearPinHook('), src.indexOf('hive.setClearPinHook(') + 300);
  assert.match(hookCall, /clearAgentPin/, 'setClearPinHook must route through the shared clearAgentPin helper');
});
