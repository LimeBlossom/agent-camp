'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

function makeHive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-batch-copy-'));
  t.after(() => rmTree(home));
  const mgr = new HiveManager(() => home);
  const root = mgr.root();
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'c-1', status: 'todo', title: 'first' }] }));
  return { mgr, root };
}

test('a pass that changed no card hands its ledger copy to the next pass; a write starts a new copy', (t) => {
  const { mgr } = makeHive(t);
  mgr.openLedgerBatch();
  const first = mgr.ledgerBatch.tasks;
  assert.notEqual(first, mgr.ledgerBatch.source, 'the batch works on a copy, never the cached ledger');
  mgr.routeOnce();
  assert.equal(mgr.ledgerBatch, null);

  mgr.openLedgerBatch();
  assert.equal(mgr.ledgerBatch.tasks, first, 'an unchanged ledger is not copied again');
  mgr.routeOnce();

  assert.equal(mgr.patchTask('c-1', { title: 'second' }), true);
  mgr.openLedgerBatch();
  assert.notEqual(mgr.ledgerBatch.tasks, first);
  assert.equal(mgr.ledgerBatch.tasks[0].title, 'second');
  mgr.routeOnce();
});

test('a batch that wrote a card is not kept for the next pass', (t) => {
  const { mgr } = makeHive(t);
  mgr.openLedgerBatch();
  const first = mgr.ledgerBatch.tasks;
  assert.equal(mgr.patchTask('c-1', { title: 'in batch' }), true);
  mgr.routeOnce();
  mgr.openLedgerBatch();
  assert.notEqual(mgr.ledgerBatch.tasks, first);
  assert.equal(mgr.ledgerBatch.tasks[0].title, 'in batch');
  mgr.routeOnce();
});
