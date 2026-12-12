'use strict';

// An agent-sdk wake moves the card it was woken for (its lead card) to doing when the wake starts:
// the scheduler hands the card id to the engine, the engine reports the start, and the session-start
// move takes that card (never a blocked or dependency-held one, and never the agent's first open card).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');

const AGENT = 'grookey';
const WOKEN = 'woken-card';
const SUCCESS = { ok: true, exit: 'done', text: '', turns: 1, costUsd: 0.02, resumed: false, dormant: false };

// ---- the scheduler hands the wake its lead card --------------------------------------------------

test('a wake request carries the lead card it was woken for', async () => {
  const wakes = [];
  const scheduler = new AgentSdkScheduler({
    enrolled: () => [AGENT],
    cwdOf: () => '/fake-worktree',
    tasks: () => [{ id: WOKEN, assignee: AGENT, status: 'todo' }, { id: 'later', assignee: AGENT, status: 'todo' }],
    inbox: () => [],
    prompt: () => 'fake prompt',
    wake: async (req) => { wakes.push(req); return SUCCESS; },
    pane: () => {},
    log: () => {},
    now: () => 1_000_000,
  });
  await scheduler.tick();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].cardId, WOKEN);
});

// ---- the engine reports the start of a wake that runs ---------------------------------------------

function engineWith(over = {}) {
  const calls = { started: [], runs: 0 };
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => over.hasKey ?? true,
    runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: (id) => '/homes/' + id,
    scratchRoot: () => '/scratch',
    runCamp: async (_script, _args, _timeout, _jobId, opts) => {
      calls.runs += 1;
      const out = ['WORKER_RESULT_BEGIN', 'all done', 'WORKER_RESULT_END',
        'CREDITS_USAGE {"route":"agent-sdk-worker","cost_usd":0.3,"num_turns":5,"session_id":"s2","is_error":false}'].join('\n');
      opts.onData(out);
      return { ok: true, stdout: out };
    },
    writePayload: () => {}, removePayload: () => {},
    getSession: () => undefined, recordSession: () => {},
    pane: () => {}, log: () => {},
    onExit: () => {},
    defaults: () => ({ maxBudgetUsd: 0.75, maxTurns: 12 }),
    started: (agentId, cardId) => calls.started.push([agentId, cardId]),
  });
  return { engine, calls };
}
const req = (over = {}) => ({ agentId: AGENT, wake: 'todo', cwd: '/wt', prompt: 'go', ...over });

test('a wake that runs reports its start with the card it was woken for', async () => {
  const { engine, calls } = engineWith();
  const r = await engine.wake(req({ cardId: WOKEN }));
  assert.equal(r.ok, true);
  assert.deepEqual(calls.started, [[AGENT, WOKEN]]);
});

test('a refused wake never reports a start', async () => {
  const { engine, calls } = engineWith({ hasKey: false });
  const r = await engine.wake(req({ cardId: WOKEN }));
  assert.equal(r.exit, 'refused');
  assert.deepEqual(calls.started, []);
  assert.equal(calls.runs, 0);
});

// ---- the session-start move takes the woken card ---------------------------------------------------

async function floor(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-session-start-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: AGENT, name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks(cards);
  return hive;
}
const card = (over) => ({ assignee: AGENT, assignment: 'pool', status: 'todo', dependsOn: [], createdAt: '2026-12-05T00:00:00Z', ...over });
const statusOf = (hive, id) => hive.tasks().tasks.find((c) => c.id === id).status;

test('an SDK wake moves the card it was woken for, not the agent first open card', async (t) => {
  const hive = await floor(t, [card({ id: 'first', createdAt: '2026-12-04T00:00:00Z' }), card({ id: WOKEN })]);
  assert.equal(hive.startedSessionOn(AGENT, WOKEN), WOKEN);
  assert.equal(statusOf(hive, WOKEN), 'doing');
  assert.equal(statusOf(hive, 'first'), 'todo');
});

test('an SDK wake never moves a blocked card it was woken for', async (t) => {
  const hive = await floor(t, [card({ id: 'held', status: 'blocked' }), card({ id: 'open' })]);
  assert.equal(hive.startedSessionOn(AGENT, 'held'), null);
  assert.equal(statusOf(hive, 'held'), 'blocked');
  assert.equal(statusOf(hive, 'open'), 'todo');
});

test('an SDK wake never moves a dependency-held card it was woken for', async (t) => {
  const hive = await floor(t, [card({ id: 'waiting', dependsOn: ['missing-dep'] }), card({ id: 'open' })]);
  assert.equal(hive.startedSessionOn(AGENT, 'waiting'), null);
  assert.equal(statusOf(hive, 'waiting'), 'todo', 'a dependency wait stays todo and is derived-blocked');
  assert.equal(statusOf(hive, 'open'), 'todo');
});

test('an SDK wake for another agent\'s card moves nothing', async (t) => {
  const hive = await floor(t, [card({ id: 'theirs', assignee: 'god-1' })]);
  assert.equal(hive.startedSessionOn(AGENT, 'theirs'), null);
  assert.equal(statusOf(hive, 'theirs'), 'todo');
});
