'use strict';

// camp-held-work-sweep-reclassifies: a hold made for the Boss records `waitingOn: 'boss'`. The sweep at Camp start and
// Boss spawn leaves it alone, whatever its reason text looks like.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const ID = 'task-20261223000000-900';
const REASON = 'the fast-forward was refused: main moved';
const passed = { repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head: 'a'.repeat(40), step: 1 };

async function floor(t, extra) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-hold-sweep-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([{ id: ID, title: 'Trim the wake prompt', description: 'd', status: 'doing', assignee: 'bulbasaur', project: 'PokeCamp', approvalRequired: false, reviewPassed: passed, dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', brief: 'b', ...extra }]);
  return { hive, card: () => hive.tasks().tasks.find((x) => x.id === ID) };
}

test('the sweep leaves work held for the Boss on hold, though its reason reads as a stale branch', async (t) => {
  const { hive, card } = await floor(t, {});
  hive.holdForBoss('harness', 'god', { repo: passed.repo, branch: passed.branch, head: passed.head, cardId: ID, target: 'main', worktree: passed.worktree }, `${ID} not merged`, REASON);
  const held = card();
  assert.equal(held.bossTriage?.waitingOn, 'boss', 'the hold is made for the Boss');
  assert.deepEqual(hive.sweepBossHolds(), []);
  assert.deepEqual(card().bossTriage, held.bossTriage);
  assert.equal(card().status, held.status);
});

test('a hold on a quote of Lime\'s answer records the Boss, so the sweep leaves it', async (t) => {
  const q = 'Merge it?';
  const { hive, card } = await floor(t, { mergeWait: { head: passed.head }, review: { by: 'lime', requestedAt: '2026-12-23T15:00:00.000Z' }, humanQA: [{ q, askedAt: '2026-12-23T15:00:00.000Z', answers: ['Yes', 'No'], a: 'No, it needs a rebase', answeredAt: '2026-12-23T16:00:00.000Z' }] });
  hive.routeHumanAnswer(ID, q, 'No, it needs a rebase');
  assert.equal(card().bossTriage?.waitingOn, 'boss');
  assert.deepEqual(hive.sweepBossHolds(), []);
  assert.ok(card().bossTriage, 'still held');
});

test('the sweep still routes a hold that was not made for the Boss', async (t) => {
  const { hive, card } = await floor(t, { bossTriage: { at: '2026-12-23T15:00:00.000Z', reason: REASON } });
  assert.deepEqual(hive.sweepBossHolds(), [ID]);
  assert.equal(card().bossTriage, undefined);
});
