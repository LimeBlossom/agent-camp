'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { settlePoolPass, PoolStallWatch, POOL_STALLED_MS } = loadTs('src/main/poolAssignment.ts');

test('a ledger write leaves the written cards cached, so the next read does not parse tasks.json again', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ledger-keep-'));
  t.after(() => rmTree(home));
  const mgr = new HiveManager(() => home);
  const root = mgr.root();
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  const file = path.join(root, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'c-1', status: 'todo', title: 'first' }, { id: 'c-2', status: 'todo', title: 'other' }] }));
  mgr.tasks();

  const real = fs.readFileSync;
  let ledgerReads = 0;
  fs.readFileSync = function (p, ...rest) { if (String(p) === file) ledgerReads++; return real.call(this, p, ...rest); };
  t.after(() => { fs.readFileSync = real; });

  assert.equal(mgr.patchTask('c-1', { title: 'second' }), true);
  const before = ledgerReads;
  const seen = mgr.tasks();
  assert.equal(ledgerReads, before, 'the read after our own write came from the cache');
  assert.deepEqual(seen, JSON.parse(real(file, 'utf8')), 'the cached value is what the file holds');
  assert.equal(seen.tasks[0].title, 'second');

  mgr.openLedgerBatch();
  assert.equal(mgr.patchTask('c-2', { title: 'batched' }), true);
  mgr.routeOnce();
  const afterBatch = ledgerReads;
  assert.equal(mgr.tasks().tasks[1].title, 'batched');
  assert.equal(ledgerReads, afterBatch, 'a batch write is cached too');
  assert.deepEqual(mgr.tasks(), JSON.parse(real(file, 'utf8')));
});

test('a pass with no claim runs canLaunch only once the stall message is due', () => {
  const cards = [{ id: '1', title: '1', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-12-06T21:00:00Z', project: 'PokeCamp', assignment: 'pool', kind: 'code' }];
  let probes = 0;
  const state = {
    workers: [{ id: 'w', dormant: true, restorable: true, live: false, idle: true, startInFlight: false, onHold: false, quotaHeld: false, wakingMail: false, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'], needs: [] }],
    canLaunch: () => { probes++; return false; }
  };
  const watch = new PoolStallWatch();
  const logs = [];
  const pass = (now) => settlePoolPass({ cards, state, proposal: null, queuedCount: 1, now, watch, claim: () => false, promoteIdle: () => {}, log: (e) => logs.push(e), warn: () => {}, noteTasksChanged: () => {} });
  pass(0);
  pass(POOL_STALLED_MS / 2);
  assert.equal(probes, 0);
  pass(POOL_STALLED_MS);
  assert.ok(probes > 0);
  const stalled = logs.find((e) => e.kind === 'pool-stalled');
  assert.equal(stalled.reason, 'w:canLaunchFalse');
  assert.match(stalled.message, /w:canLaunchFalse/);
});
