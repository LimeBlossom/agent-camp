'use strict';

// creditsReservedFor: "merge-review" keeps the promo credit for merge reviews. With it on, an SDK
// worker wake, a credits card run and any other credits job are refused with a reason; a merge
// review still runs. Off (unset) changes nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { CreditsLedger } = loadTs('src/main/creditsLedger.ts');
const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
const { CreditsCardRunner } = loadTs('src/main/creditsCardRunner.ts');
const { AgentSdkWorkerEngine } = loadTs('src/main/agentSdkWorker.ts');

function ledger(reservedFor) {
  let stored = { balanceUsd: 15, expiresOn: '2026-12-12', readAt: Date.parse('2026-12-05T00:00:00Z'), spentUsd: 0 };
  const boss = [];
  return {
    l: new CreditsLedger({
      load: () => stored, save: (s) => { stored = s; }, usageRows: () => [], now: () => Date.parse('2026-12-06T00:00:00Z'),
      notifyBoss: (subject, body) => boss.push({ subject, body }), reservedFor: () => reservedFor
    }),
    boss
  };
}

test('reserve on: a non-merge-review job is refused with the reason; a merge review is not', () => {
  const { l } = ledger('merge-review');
  const why = l.reserveRefusal('other');
  assert.match(why, /reserved for merge-review/);
  assert.equal(l.reserveRefusal('merge-review'), null);
  assert.match(l.refusalFor('sdk-wake'), /reserved for merge-review/);
  assert.equal(l.refusalFor('merge-review'), null);
});

test('reserve off (unset): nothing is refused by the reserve', () => {
  const { l } = ledger(undefined);
  assert.equal(l.reserveRefusal('other'), null);
  assert.equal(l.refusalFor('sdk-wake'), null);
});

test('reserve on: the broker refuses a credits script without the merge-review kind, runs a merge review', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reserve-'));
  const script = path.join(home, 's.mjs');
  fs.writeFileSync(script, 'console.log("ran");');
  const logs = [];
  const { l } = ledger('merge-review');
  const b = new CreditsJobBroker({
    hiveRoot: () => home, agent: () => ({ cwd: home, extraDirs: [] }), allowed: () => true, getKey: () => 'sk-ant-test-1',
    notify: () => {}, log: (e) => logs.push(e), resultsRoot: () => path.join(home, 'results'),
    parentEnv: () => ({ PATH: process.env.PATH }), ledger: () => l
  });
  const refused = await b.runCamp(script, [], 10, 'sdk1', { agentId: 'a1' });
  assert.equal(refused.ok, false);
  assert.match(refused.stdout, /^refused: .*reserved for merge-review/);
  assert.ok(logs.some((e) => e.kind === 'credits-reserve-refused' && e.jobId === 'sdk1'));
  const review = await b.runCamp(script, [], 10, 'merge-review-abc', { kind: 'merge-review' });
  assert.equal(review.ok, true, review.stdout);
  assert.match(review.stdout, /ran/);
});

test('reserve on: a credits card run is refused by its ledger check', async () => {
  const { l } = ledger('merge-review');
  const runner = new CreditsCardRunner({
    getCard: () => ({ id: 'c1', status: 'todo', title: 'T', description: 'D' }), patchCard: () => true,
    hasKey: () => true, ledgerRefusal: () => l.refusalFor('credits-card'), allowedRoots: () => [os.tmpdir()], mergeTargets: () => [],
    runnerScript: () => __filename, sdkDir: () => os.tmpdir(), scratchRoot: () => os.tmpdir(),
    runCamp: async () => ({ ok: true, stdout: '' }), log: () => {}
  });
  const res = await runner.run({ cardId: 'c1', mode: 'readonly' });
  assert.equal(res.ok, false);
  assert.match(res.error, /reserved for merge-review/);
});

test('reserve on: an SDK wake is refused before any run starts', async () => {
  let runs = 0; const logs = []; const exits = [];
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: () => '/h', scratchRoot: () => '/s',
    runCamp: async () => { runs++; return { ok: true, stdout: '' }; },
    writePayload: () => {}, removePayload: () => {}, getSession: () => undefined, recordSession: () => {},
    pane: () => {}, log: (e) => logs.push(e), onExit: (id, why) => exits.push([id, why]),
    reserveRefusal: () => 'the promo credit is reserved for merge-review jobs (creditsReservedFor); this SDK wake is refused'
  });
  const res = await engine.wake({ agentId: 'a', wake: 'doing', cwd: '/wt', prompt: 'p' });
  assert.equal(res.ok, false);
  assert.equal(res.exit, 'refused');
  assert.match(res.error, /reserved for merge-review/);
  assert.equal(runs, 0);
  assert.ok(logs.some((e) => e.kind === 'agent-sdk-wake' && e.exit === 'refused'));
});
