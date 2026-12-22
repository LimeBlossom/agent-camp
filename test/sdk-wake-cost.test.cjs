'use strict';

/** A headless (Agent SDK) worker's cost reads like a PTY row's: the running wake is priced live from each turn's usage,
 *  the settled wakes sum into a cumulative total that survives a restart, and the row shows both. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { parseWorkerEvent } = loadTs('src/main/agentSdkWorker.ts');
const { sdkStateSnapshot, sdkRowFacts, sdkRowLine } = loadTs('src/shared/sdkAgentView.ts');
const { SdkCostTotals } = loadTs('src/main/sdkCostTotals.ts');
const { estimateCostUsd } = loadTs('src/main/pricing.ts');

const ID = 'squirtle-mx8ikxoy';
const CARD = 'card-1';
const NOW = Date.parse('2026-12-06T01:00:00Z');
const MODEL = 'claude-sonnet-5-6';

const usageEv = (messageId, over = {}) => ({ t: 'usage', messageId, model: MODEL, input: 1_000_000, output: 0, cacheRead: 0, cacheCreation: 0, ...over });
const priced = (ev) => estimateCostUsd(ev.model, { inputTokens: ev.input, outputTokens: ev.output, cacheReadTokens: ev.cacheRead, cacheWriteTokens: ev.cacheCreation });

/** An in-memory stand-in for the file the totals persist to, shared between "restarts". */
function diskStore(init = {}) {
  const disk = { data: { ...init }, writes: 0 };
  return { disk, deps: { load: () => ({ ...disk.data }), save: (t) => { disk.data = { ...t }; disk.writes += 1; } } };
}

/** One scheduler tick that runs one wake of the worker's doing card. `body` plays the runner's stream and returns the wake's cost. */
async function oneWake(costs, body) {
  let s = null;
  s = new AgentSdkScheduler({
    enrolled: () => [ID],
    tasks: () => [{ id: CARD, assignee: ID, status: 'doing', kind: 'code', sendBacks: 0 }],
    inbox: () => [],
    cwdOf: () => '/wt',
    prompt: () => 'wake prompt',
    wake: async () => {
      const costUsd = await body((ev) => s.noteEvent(ID, ev), () => sdkStateSnapshot([ID], s, NOW, 600_000));
      return { ok: true, exit: 'done', text: '', turns: 2, resumed: false, dormant: false, ...(costUsd !== undefined ? { costUsd } : {}) };
    },
    pane: () => {},
    log: () => {},
    now: () => NOW,
    ...(costs ? { costs } : {})
  });
  await s.tick();
  return s;
}

test('parseWorkerEvent reads a turn usage event and drops one without a message id', () => {
  const ev = usageEv('msg_1', { input: 10, output: 5, cacheRead: 3, cacheCreation: 2 });
  assert.deepEqual(parseWorkerEvent('WORKER_EVENT ' + JSON.stringify(ev)), ev);
  assert.equal(parseWorkerEvent('WORKER_EVENT ' + JSON.stringify({ ...ev, messageId: '' })), null);
});

test('the runner reports each assistant message usage, keyed by its message id', () => {
  const src = read('resources/agent-sdk-worker-runner.mjs');
  assert.match(src, /t: 'usage'/);
  assert.match(src, /messageId/);
});

test('the running wake is priced live, and a message seen twice is counted once', async () => {
  let live = null;
  await oneWake(null, async (emit, snap) => {
    emit(usageEv('msg_1'));
    emit(usageEv('msg_1'));
    live = snap().wakes[ID];
    return 0.04;
  });
  assert.equal(live.running, true);
  assert.ok(Math.abs(live.usd - priced(usageEv('msg_1'))) < 1e-12, 'one message priced once');
  assert.ok(live.usd > 0);
});

test('a settled wake adds its real cost to the worker total, and the total survives a restart', async () => {
  const { disk, deps } = diskStore();
  const costs = new SdkCostTotals(deps);
  await oneWake(costs, async () => 0.05);
  assert.equal(new SdkCostTotals(deps).usdFor(ID), 0.05);
  await oneWake(new SdkCostTotals(deps), async () => 0.07);
  assert.ok(Math.abs(new SdkCostTotals(deps).usdFor(ID) - 0.12) < 1e-12, 'the second wake adds to the first');
  assert.ok(disk.writes >= 2);
});

test('a wake that ends without a result is charged its running estimate, not zero', async () => {
  const { deps } = diskStore();
  const costs = new SdkCostTotals(deps);
  await oneWake(costs, async (emit) => { emit(usageEv('msg_9')); return undefined; });
  assert.ok(Math.abs(costs.usdFor(ID) - priced(usageEv('msg_9'))) < 1e-12);
});

test('the snapshot carries each worker total, and the row shows the live wake and the total', async () => {
  const { deps } = diskStore({ [ID]: 0.2 });
  const costs = new SdkCostTotals(deps);
  let runningRow = null;
  await oneWake(costs, async (emit, snap) => {
    emit(usageEv('msg_1'));
    const s = snap();
    assert.equal(s.costs[ID], 0.2);
    runningRow = sdkRowLine(sdkRowFacts(ID, s));
    return 0.1;
  });
  assert.match(runningRow, /\$\d+\.\d{2} so far/);
  assert.match(runningRow, /total \$0\.20/);
});

test('an idle row shows the last wake and the cumulative total', async () => {
  const { deps } = diskStore({ [ID]: 1.5 });
  const costs = new SdkCostTotals(deps);
  const s = await oneWake(costs, async () => 0.25);
  const row = sdkRowFacts(ID, sdkStateSnapshot([ID], s, NOW, 600_000));
  assert.match(row.progress, /\$0\.25/);
  assert.match(row.progress, /total \$1\.75/);
});

test('SdkCostTotals ignores bad figures and loads lazily', () => {
  let loads = 0;
  const t = new SdkCostTotals({ load: () => { loads += 1; return { a: 2, b: -1, c: 'x' }; }, save: () => {} });
  assert.equal(loads, 0);
  assert.equal(t.usdFor('a'), 2);
  assert.equal(t.usdFor('b'), 0);
  assert.equal(t.usdFor('c'), 0);
  t.add('a', NaN);
  t.add('a', -3);
  assert.equal(t.usdFor('a'), 2);
  assert.equal(loads, 1);
});

test('the app persists the worker totals to the hive scratch folder and hands them to the scheduler', () => {
  const src = indexSource();
  assert.match(src, /agent-sdk-cost-totals\.json/);
  assert.match(src, /costs: sdkCostTotals/);
});
