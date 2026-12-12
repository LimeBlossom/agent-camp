'use strict';

/** Agent SDK wakes: a resumed session's result rows carry the session's CUMULATIVE cost, so only the
 *  delta is shown and charged; an active streaming wake counts as progress and as awake, mail that
 *  arrives during it is queued (not lost, not a second wake), and a silent wake is a real stall.
 *  Fixture numbers are the sanitized trace from camp-agent-sdk-wake-budget-overrun. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { SessionCostMeter } = loadTs('src/main/sdkSessionCost.ts');
const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
const { AgentSdkScheduler, sdkWakeActivity, SDK_WAKE_STALL_MS } = loadTs('src/main/agentSdkScheduler.ts');
const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const mem = () => { let s = {}; return { load: () => s, save: (x) => { s = JSON.parse(JSON.stringify(x)); } }; };

test('resumed session: charge the delta over the last known baseline, not each cumulative snapshot', () => {
  const m = new SessionCostMeter(mem());
  m.seed('S1', 0.7307826);
  near(m.delta('S1', 0.9887455), 0.2579629);
  near(m.delta('S1', 1.248627), 0.2598815);
  near(0.2579629 + 0.2598815, 1.248627 - 0.7307826);
});

test('a duplicate snapshot charges nothing', () => {
  const m = new SessionCostMeter(mem());
  m.seed('S1', 1);
  near(m.delta('S1', 1.5), 0.5);
  assert.equal(m.delta('S1', 1.5), 0);
});

test('a fresh session starts at zero; a counter that goes backwards is a new counter', () => {
  const m = new SessionCostMeter(mem());
  near(m.delta('NEW', 0.4), 0.4);
  near(m.delta('NEW', 0.9), 0.5);
  near(m.delta('NEW', 0.2), 0.2);
});

test('the baseline survives an app restart', () => {
  const store = mem();
  const a = new SessionCostMeter(store);
  a.delta('S1', 2);
  const b = new SessionCostMeter(store);
  near(b.delta('S1', 2.25), 0.25);
});

test('an earlier ledger record seeds the baseline without being rewritten', () => {
  const rows = [
    { kind: 'credits-usage', session_id: 'S1', cost_usd: 0.1 },
    { kind: 'credits-usage', session_id: 'S1', cost_usd: 0.7307826 },
    { kind: 'credits-usage', session_id: 'S2', cost_usd: 0.3 },
    { kind: 'other', session_id: 'S1', cost_usd: 99 },
    { kind: 'credits-usage', cost_usd: 5 }
  ];
  const before = JSON.stringify(rows);
  const m = new SessionCostMeter(mem());
  m.seedFromLog(rows);
  near(m.delta('S1', 0.9887455), 0.9887455 - 0.7307826);
  near(m.delta('S2', 0.3), 0);
  assert.equal(JSON.stringify(rows), before);
});

test('the broker logs and charges deltas for a cumulative session and returns their sum', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-cost-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = path.join(home, 'r.mjs');
  fs.writeFileSync(script, [
    'console.log(\'CREDITS_USAGE \' + JSON.stringify({ session_id: "S1", cost_usd: 0.9887455, num_turns: 18 }));',
    'console.log(\'CREDITS_USAGE \' + JSON.stringify({ session_id: "S1", cost_usd: 1.248627, num_turns: 1 }));'
  ].join('\n'));
  const logs = [], charged = [];
  const meter = new SessionCostMeter(mem());
  meter.seed('S1', 0.7307826);
  const broker = new CreditsJobBroker({
    hiveRoot: () => path.join(home, 'hive'), agent: () => null, allowed: () => false, getKey: () => 'sk-ant-test-0123456789',
    notify: () => {}, log: (e) => logs.push(e), resultsRoot: () => path.join(home, 'results'),
    parentEnv: () => ({ PATH: process.env.PATH }),
    ledger: () => ({ refusal: () => null, record: (c) => charged.push(c), exhaust: () => {} })
  });
  const r = await broker.runCamp(script, [], 30, 'j1', { agentId: 'a1', cumulativeSessions: meter });
  const rows = logs.filter((l) => l.kind === 'credits-usage');
  assert.equal(rows.length, 2);
  near(rows[0].cost_usd, 0.2579629); near(rows[1].cost_usd, 0.2598815);
  near(rows[0].cumulative_cost_usd, 0.9887455);
  near(charged[0] + charged[1], 0.5178444);
  near(r.costUsd, 0.5178444);
});

test('without the option the broker still logs raw rows (merge reviews and credit cards)', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-cost2-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = path.join(home, 'r.mjs');
  fs.writeFileSync(script, 'console.log(\'CREDITS_USAGE \' + JSON.stringify({ session_id: "S1", cost_usd: 0.5 }));');
  const logs = [];
  const broker = new CreditsJobBroker({ hiveRoot: () => home, agent: () => null, allowed: () => false, getKey: () => 'sk-ant-test-0123456789', notify: () => {}, log: (e) => logs.push(e), resultsRoot: () => home, parentEnv: () => ({ PATH: process.env.PATH }) });
  const r = await broker.runCamp(script, [], 30, 'j2', { agentId: 'a1' });
  near(logs.find((l) => l.kind === 'credits-usage').cost_usd, 0.5);
  assert.equal(r.costUsd, undefined);
});

test('the engine reports the metered delta', async () => {
  const stdout = 'CREDITS_USAGE {"session_id":"S1","cost_usd":0.9887455,"num_turns":18}\nCREDITS_USAGE {"session_id":"S1","cost_usd":1.248627,"num_turns":1}\n';
  const mk = () => new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => 'r', sdkDir: () => 'd', agentHome: () => 'h', scratchRoot: () => os.tmpdir(),
    runCamp: async () => ({ ok: true, stdout, costUsd: 0.5178444 }),
    writePayload: () => {}, removePayload: () => {}, getSession: () => 'S1', recordSession: () => {}, pane: () => {}, log: () => {}
  });
  const res = await mk().wake({ agentId: 'a1', wake: 'doing', cwd: '/x', prompt: 'p' });
  near(res.costUsd, 0.5178444);
  assert.equal(res.turns, 19);
});

function sched(over = {}) {
  let now = 1_000_000;
  const inbox = [{ id: 'm1', from: 'god', subject: 's', act: 'inform' }];
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = new AgentSdkScheduler({
    enrolled: () => ['a1'], cwdOf: () => '/x',
    tasks: () => [{ id: 't1', status: 'doing', assignee: 'a1' }], inbox: () => inbox,
    prompt: () => 'p', wake: async () => { await gate; return { ok: true, exit: 'done', text: '', turns: 1, resumed: true, dormant: true }; },
    pane: () => {}, log: () => {}, now: () => now, ...over
  });
  return { s, inbox, release, tick: (ms) => { now += ms; }, now: () => now };
}

test('an active wake is awake, streaming counts as progress, and mail that arrives meanwhile is queued', async () => {
  const r = sched();
  const done = r.s.tick();
  assert.equal(r.s.isRunning('a1'), true);
  r.tick(30_000);
  r.s.noteStream('a1');
  r.inbox.push({ id: 'm2', from: 'unity-broker', subject: 'lose-compile1 failed', act: 'inform' });
  const a = sdkWakeActivity(r.s, 'a1', r.now());
  assert.equal(a.running, true);
  assert.equal(a.lastStreamAt, r.now());
  assert.equal(a.stalled, false);
  assert.deepEqual(a.queuedMessageIds, ['m2']);
  assert.equal(r.s.wakeCount?.('a1') ?? 1, 1);
  r.release();
  await done;
  const after = sdkWakeActivity(r.s, 'a1', r.now());
  assert.equal(after.running, false);
  assert.deepEqual(after.queuedMessageIds, []);
});

test('a wake that streams nothing past the stall limit is a real stall', async () => {
  const r = sched();
  const done = r.s.tick();
  r.tick(SDK_WAKE_STALL_MS - 1);
  assert.equal(sdkWakeActivity(r.s, 'a1', r.now()).stalled, false);
  r.tick(2);
  assert.equal(sdkWakeActivity(r.s, 'a1', r.now()).stalled, true);
  r.s.noteStream('a1');
  assert.equal(sdkWakeActivity(r.s, 'a1', r.now()).stalled, false);
  r.release();
  await done;
});

test('queued mail is picked up by one later serial wake, never a parallel one', async () => {
  let calls = 0, release;
  const gate = new Promise((x) => { release = x; });
  const inbox = [{ id: 'm1', from: 'god', subject: 's', act: 'inform' }];
  const s = new AgentSdkScheduler({
    enrolled: () => ['a1'], cwdOf: () => '/x', tasks: () => [], inbox: () => inbox, prompt: () => 'p',
    wake: async () => { calls++; if (calls === 1) await gate; inbox.length = 0; return { ok: true, exit: 'done', text: '', turns: 1, resumed: true, dormant: true }; },
    pane: () => {}, log: () => {}
  });
  const first = s.tick();
  inbox.push({ id: 'm2', from: 'unity-broker', subject: 'x', act: 'inform' });
  await s.tick();
  assert.equal(calls, 1);
  release();
  await first;
  assert.equal(calls, 1);
});
