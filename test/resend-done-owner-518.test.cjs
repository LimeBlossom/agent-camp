'use strict';

// Card 518: a resend-done notice for a pooled card with no assignee goes to the worker that owns the branch, never an arbitrary pool worker.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

async function floor(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'resend-owner-518-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'tepig', name: 'Tepig', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'c1', title: 'c1', status: 'doing', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', brief: 'b', ...card }]);
  return { hive, card: () => hive.tasks().tasks.find((x) => x.id === 'c1') };
}
const passed = { assignee: undefined, assignment: 'pool', branch: 'tepig/x', reviewPassed: { head: 'abc1234', at: '2026-12-11T10:00:00.000Z' } };

test('review-passed-lost on a pooled card with branch tepig/x goes to Tepig, claimed first', async (t) => {
  const { hive, card } = await floor(t, passed);
  assert.equal(hive.routeReviewWait('c1', { cause: 'review-passed-lost' }), 'worker');
  assert.equal(card().assignee, 'tepig');
  assert.equal(card().status, 'todo');
});

test('a pooled card with no owner trace and no branch prefix goes to the pool, never a named worker', async (t) => {
  const { hive, card } = await floor(t, { ...passed, branch: 'nobody/x' });
  assert.equal(hive.routeReviewWait('c1', { cause: 'review-passed-lost' }), 'pool');
  assert.ok(!card().assignee);
});

test('replayReviewedDone for a pooled tepig/x card writes the replay into Tepig outbox and claims the card', async (t) => {
  const { hive, card } = await floor(t, { ...passed, status: 'todo', review: { by: 'god', stage: 'merge-review' } });
  hive.replayReviewedDone('c1');
  const file = path.join(hive.root(), 'agents', 'tepig', 'outbox', 'review-accepted-c1.json');
  assert.ok(fs.existsSync(file), 'replay lands in the branch owner outbox');
  assert.ok(!fs.existsSync(path.join(hive.root(), 'agents', 'bulbasaur', 'outbox', 'review-accepted-c1.json')), 'never an arbitrary pool worker');
  assert.equal(card().releasedBy, 'tepig');
});

test('a landed dependency requeues a pooled accepted tepig/x card with Tepig as the preferred worker', async (t) => {
  const { hive, card } = await floor(t, { ...passed, status: 'todo' });
  await hive.resumeReviewWaits();
  assert.notEqual(card().assignee, 'bulbasaur');
  assert.ok(card().assignee === 'tepig' || card().preferredAssignee === 'tepig', JSON.stringify({ a: card().assignee, p: card().preferredAssignee }));
});
