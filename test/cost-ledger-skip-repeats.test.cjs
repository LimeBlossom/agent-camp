'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { parseCostLedger } = loadTs('src/main/usageLedger.ts');
const { CostLedgerTotals } = loadTs('src/main/costLifetime.ts');

function sample(over = {}) {
  return {
    agentId: 'a', sessionId: 's1', ts: 1, input: 10, output: 5,
    cacheRead: 2, cacheCreation: 1, model: 'm', usd: 1.5, ...over
  };
}

function freshHive(home) {
  const hive = new HiveManager(() => home);
  return hive;
}

function homeDir() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ledger-'));
  fs.mkdirSync(path.join(home, 'hive'));
  return home;
}

async function lines(hive, home) {
  await hive.flushWrites();
  const hit = [home, path.join(home, 'hive')].map((d) => path.join(d, 'cost-ledger.jsonl')).find((p) => fs.existsSync(p));
  return hit ? fs.readFileSync(hit, 'utf8').split('\n').filter(Boolean) : [];
}

test('identical samples (ts aside) write one row; any changed field writes another', async () => {
  const home = homeDir();
  const hive = freshHive(home);
  hive.appendCostLedger(sample({ ts: 1 }));
  hive.appendCostLedger(sample({ ts: 2 }));
  hive.appendCostLedger(sample({ ts: 3 }));
  assert.equal((await lines(hive, home)).length, 1);
  for (const [i, over] of [{ input: 11 }, { output: 6 }, { cacheRead: 3 }, { cacheCreation: 2 }, { model: 'n' }, { usd: 2 }].entries()) {
    hive.appendCostLedger(sample({ ts: 10 + i, ...over }));
    hive.appendCostLedger(sample({ ts: 20 + i, ...over }));
  }
  assert.equal((await lines(hive, home)).length, 7);
});

test('another session or agent with the same numbers is its own row', async () => {
  const home = homeDir();
  const hive = freshHive(home);
  hive.appendCostLedger(sample());
  hive.appendCostLedger(sample({ sessionId: 's2' }));
  hive.appendCostLedger(sample({ agentId: 'b' }));
  assert.equal((await lines(hive, home)).length, 3);
});

test('after a restart the first sample is written even if it matches the pre-restart row', async () => {
  const home = homeDir();
  const first = freshHive(home);
  first.appendCostLedger(sample());
  await first.flushWrites();
  const second = freshHive(home);
  second.appendCostLedger(sample({ ts: 99 }));
  second.appendCostLedger(sample({ ts: 100 }));
  assert.equal((await lines(second, home)).length, 2);
});

test('parseCostLedger and costLifetime give the same totals with and without repeats', async () => {
  const mk = (s) => JSON.stringify({
    agent_id: s.agentId, session_id: s.sessionId, ts: s.ts, input: s.input, output: s.output,
    cache_read: s.cacheRead, cache_creation: s.cacheCreation, model: s.model, usd: s.usd
  });
  const steps = [
    sample({ usd: 1 }), sample({ usd: 4 }), sample({ usd: 9 }),
    sample({ sessionId: 's2', usd: 0.5 }), sample({ sessionId: 's2', usd: 2 })
  ];
  const withRepeats = steps.flatMap((s, i) => [mk({ ...s, ts: i }), mk({ ...s, ts: i + 0.1 }), mk({ ...s, ts: i + 0.2 })]);
  const without = steps.map((s, i) => mk({ ...s, ts: i }));
  assert.deepEqual(parseCostLedger(withRepeats.join('\n')), parseCostLedger(without.join('\n')));
  const total = async (ls) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cost-'));
    const p = path.join(dir, 'cost-ledger.jsonl');
    fs.writeFileSync(p, `${ls.join('\n')}\n`);
    const t = new CostLedgerTotals();
    await t.refreshFully(p);
    return t.usdFor('a');
  };
  assert.equal(await total(withRepeats), await total(without));
});
