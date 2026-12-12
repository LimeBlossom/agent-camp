'use strict';

/** Forward review of 77d1e8dfe: the returned SDK wake cost must equal what the ledger was charged
 *  (attributed, unattributed and retried runs alike), baselines recover from a missing, corrupt or
 *  unwritable file, and mail that arrives during one wake is delivered, exactly, to the next serial wake. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { SessionCostMeter } = loadTs('src/main/sdkSessionCost.ts');
const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const mem = (init = {}) => { let s = init; return { load: () => s, save: (x) => { s = JSON.parse(JSON.stringify(x)); } }; };

function broker(t, lines) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-corr-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = path.join(home, 'r.mjs');
  fs.writeFileSync(script, lines.map((u) => `console.log('CREDITS_USAGE ' + ${JSON.stringify(JSON.stringify(u))});`).join('\n'));
  const logs = [], charged = [];
  const b = new CreditsJobBroker({
    hiveRoot: () => home, agent: () => null, allowed: () => false, getKey: () => 'sk-ant-test-0123456789',
    notify: () => {}, log: (e) => logs.push(e), resultsRoot: () => home, parentEnv: () => ({ PATH: process.env.PATH }),
    ledger: () => ({ refusal: () => null, record: (c) => charged.push(c), exhaust: () => {} })
  });
  const run = (meter) => b.runCamp(script, [], 30, 'j', { agentId: 'a1', cumulativeSessions: meter });
  return { run, logs, charged };
}
const sum = (xs) => xs.reduce((a, c) => a + (typeof c === 'number' ? c : 0), 0);

test('mixed attributed and unattributed rows: returned cost equals the ledger charge', async (t) => {
  const m = new SessionCostMeter(mem()); m.seed('S1', 0.4);
  const b = broker(t, [{ session_id: 'S1', cost_usd: 1.0 }, { cost_usd: 0.25 }]);
  const r = await b.run(m);
  near(sum(b.charged), 0.85);
  near(r.costUsd, sum(b.charged));
});

test('only unattributed rows: the returned cost is their raw sum, never zero', async (t) => {
  const b = broker(t, [{ cost_usd: 0.1 }, { cost_usd: 0.2 }]);
  const r = await b.run(new SessionCostMeter(mem()));
  near(sum(b.charged), 0.3);
  near(r.costUsd, 0.3);
});

test('rows without a numeric cost add nothing and do not poison the total', async (t) => {
  const b = broker(t, [{ session_id: 'S1' }, { session_id: 'S2', cost_usd: 'x' }, { cost_usd: 0.5 }]);
  const r = await b.run(new SessionCostMeter(mem()));
  near(r.costUsd, 0.5);
});

test('a corrupt baseline file is sanitized; an unreadable or unwritable one never breaks metering', () => {
  const m = new SessionCostMeter(mem({ S1: 'x', S2: NaN, S3: -1, S4: 2, S5: null }));
  near(m.delta('S1', 0.5), 0.5);
  near(m.delta('S3', 0.5), 0.5);
  near(m.delta('S4', 2.5), 0.5);
  const unreadable = new SessionCostMeter({ load: () => { throw new Error('EACCES'); }, save: () => {} });
  near(unreadable.delta('S1', 0.3), 0.3);
  const unwritable = new SessionCostMeter({ load: () => ({}), save: () => { throw new Error('ENOSPC'); } });
  near(unwritable.delta('S1', 1), 1);
  near(unwritable.delta('S1', 1.4), 0.4);
});

test('a lost baseline file recovers from the logged cumulative figures after a restart', async (t) => {
  const first = broker(t, [{ session_id: 'S1', cost_usd: 1.2 }]);
  await first.run(new SessionCostMeter(mem({ S1: 0.7 })));
  const logged = first.logs.filter((l) => l.kind === 'credits-usage');
  near(logged[0].cost_usd, 0.5); near(logged[0].cumulative_cost_usd, 1.2);
  const restarted = new SessionCostMeter(mem({}));
  restarted.seedFromLog(logged);
  near(restarted.delta('S1', 1.5), 0.3);
});

function engine(runs) {
  const logs = [];
  let n = 0;
  const e = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => 'r', sdkDir: () => 'd', agentHome: () => 'h', scratchRoot: () => os.tmpdir(),
    runCamp: async () => runs[n++],
    writePayload: () => {}, removePayload: () => {}, getSession: () => 'OLD', recordSession: () => {}, clearSession: () => {},
    pane: () => {}, log: (x) => logs.push(x)
  });
  return { e, logs };
}

test('a resume-miss retry returns the cost and turns of both attempts, as the ledger was charged', async () => {
  const { e, logs } = engine([
    { ok: false, stdout: 'CREDITS_USAGE {"session_id":"OLD","is_error":true,"error":"no conversation found","num_turns":1,"cost_usd":0.1}\n', costUsd: 0.1 },
    { ok: true, stdout: 'CREDITS_USAGE {"session_id":"NEW","cost_usd":0.4,"num_turns":3}\n', costUsd: 0.4 }
  ]);
  const res = await e.wake({ agentId: 'a1', wake: 'doing', cwd: '/x', prompt: 'p' });
  assert.equal(res.ok, true);
  near(res.costUsd, 0.5);
  assert.equal(res.turns, 4);
  near(logs.find((l) => l.kind === 'agent-sdk-wake').costUsd, 0.5);
});

test('mail that arrives during a wake is delivered to the next serial wake, and only that mail', async () => {
  const inbox = [{ id: 'm1', to: 'a1', from: 'god', act: 'inform', subject: 'first' }];
  const tasks = [];
  const picks = [], prompts = [];
  let calls = 0, releaseFirst, concurrent = 0, maxConcurrent = 0;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const s = new AgentSdkScheduler({
    enrolled: () => ['a1'], cwdOf: () => '/x', tasks: () => tasks, inbox: () => inbox.slice(),
    prompt: (_id, pick) => { picks.push(pick); const p = `msgs:${pick.messageIds.join(',')}`; prompts.push(p); return p; },
    wake: async (req) => {
      calls++; concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
      if (calls === 1) {
        await firstGate;
        const i = inbox.findIndex((m) => m.id === 'm1'); inbox.splice(i, 1); // the worker acked m1
      } else {
        inbox.length = 0;
      }
      concurrent--;
      return { ok: true, exit: 'done', text: '', turns: 1, resumed: true, dormant: false, prompt: req.prompt };
    },
    pane: () => {}, log: () => {}
  });
  const first = s.tick();
  inbox.push({ id: 'm2', to: 'a1', from: 'unity-broker', act: 'inform', subject: 'lose-compile1 failed' });
  assert.deepEqual(s.queuedMessageIds('a1'), ['m2']);
  await s.tick(); // still running: no second wake
  assert.equal(calls, 1);
  releaseFirst();
  await first;
  assert.deepEqual(picks[0].messageIds, ['m1']);
  await s.tick();
  assert.equal(calls, 2);
  assert.deepEqual(picks[1].messageIds, ['m2']);
  assert.deepEqual(prompts, ['msgs:m1', 'msgs:m2']);
  assert.equal(maxConcurrent, 1);
  await s.tick();
  assert.equal(calls, 2, 'nothing left to deliver');
});
