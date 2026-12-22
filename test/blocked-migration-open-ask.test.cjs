'use strict';

// A card held blocked by an open Lime ask (card 2192's sweep) is not a legacy blocked card. The startup migration
// must leave it alone, or every Camp start unblocks it, routes a fake legacy review and the sweep blocks it again.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { migrateBlockedCards } = loadTs('src/main/autoUnblockDependents.ts');

const OPEN = [{ q: 'merge this?', askedAt: '2026-12-21T19:00:00Z' }];
const MERGE_NOTE = 'merged into lime/local at abc1234';

test('migrateBlockedCards leaves a blocked card with an open Lime ask untouched', () => {
  const held = { id: 'held', status: 'blocked', assignee: 'w', humanQA: OPEN, merges: [{ sha: 'abc1234' }], notes: MERGE_NOTE, updatedAt: '2026-12-21T19:00:00Z' };
  const out = migrateBlockedCards([held], '2026-12-21T20:00:00.000Z');
  assert.equal(out[0], held, 'the same object comes back: no status change, no review wait, no triage');
});

test('the startup migration reports no open-ask card and writes no backup when only open-ask cards are blocked', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-mig-ask-')));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.stopRouter?.();
  hive.writeTasks([
    { id: 'held', title: 'held', status: 'blocked', assignee: 'god', humanQA: OPEN, merges: [{ sha: 'abc1234' }], notes: MERGE_NOTE },
  ]);
  hive.flushWritesSync?.();
  const r = hive.migrateBlockedCardsToWaitingOn();
  assert.deepEqual(r.migrated, []);
  assert.equal(r.backup, undefined);
  assert.deepEqual(fs.readdirSync(hive.root()).filter((f) => f.startsWith('tasks.json.bak-waiting-on-')), []);
  const card = hive.readLedger().find((c) => c.id === 'held');
  assert.equal(card.status, 'blocked');
  assert.equal(card.review, undefined);
});
