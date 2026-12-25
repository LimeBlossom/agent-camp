'use strict';

// Card camp-verdicts-close-skips-accepted-head: the pending gate is a typed field, so open cards whose worker note already
// declared one are stamped once at start and are not auto-merged.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

test('old worker notes are stamped once; harness notes, sent-back and done cards are not', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-gate-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  const card = (id, extra) => ({ id, title: id, status: 'doing', assignee: 'w1', createdAt: '2026-12-12T00:00:00Z', ...extra });
  hive.writeTasks([
    card('waits', { notes: '2026-12-20 10:00 CST fix in; awaiting Lime' }),
    card('quoted', { notes: '2026-12-20 10:00 CST harness: the finding says awaiting Lime' }),
    card('sent-back', { notes: ['awaiting Lime', 'rework from harness: fix it'] }),
    card('closed', { status: 'done', notes: 'awaiting Lime' })
  ]);
  assert.deepEqual(hive.migratePendingGates(), ['waits']);
  const read = (id) => hive.tasks().tasks.find((c) => c.id === id);
  assert.equal(read('waits').pendingGate.round, '0:0');
  assert.equal(read('quoted').pendingGate, undefined);
  hive.writeTasks([...hive.tasks().tasks, card('later', { notes: 'awaiting Lime' })]);
  assert.deepEqual(hive.migratePendingGates(), [], 'one time only');
});
