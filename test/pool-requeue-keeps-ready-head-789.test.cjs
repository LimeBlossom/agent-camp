const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-09T15:00:00Z';

function readyCard(extra = {}) {
  return {
    id: 'c-789', title: 'Ready head card', status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW,
    project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: 'w1',
    testsReady: { branch: 'w1/c-789', worktree: '/tmp/x', head: 'abc1234', uncovered: [] },
    ...extra
  };
}

async function setup(t, { live, unavailable }, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-789-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => live);
  hive.setPoolWorkerUnavailableSource((id) => unavailable.includes(id));
  hive.setFreshStartHook(() => {});
  hive.writeTasks([card]);
  return hive;
}

test('a card holding its worker\'s ready head keeps the assignee when the worker is unavailable (card 789)', async (t) => {
  const hive = await setup(t, { live: [], unavailable: ['w1'] }, readyCard());
  hive.reclaimUnavailablePoolCards();
  const c = hive.tasks().tasks.find((x) => x.id === 'c-789');
  assert.equal(c.assignee, 'w1');
});

test('a doing card with a ready head on an unavailable owner is still reclaimed (3436 T10 contract)', async (t) => {
  const hive = await setup(t, { live: [], unavailable: ['w1'] }, readyCard({ status: 'doing' }));
  hive.reclaimUnavailablePoolCards();
  assert.equal(hive.tasks().tasks.find((x) => x.id === 'c-789').assignee, '');
});

test('control: the same card without a ready head is still re-queued', async (t) => {
  const hive = await setup(t, { live: [], unavailable: ['w1'] }, readyCard({ testsReady: undefined }));
  hive.reclaimUnavailablePoolCards();
  assert.equal(hive.tasks().tasks.find((x) => x.id === 'c-789').assignee, '');
});

test('todo-patch on a ready-head card keeps the assignee when the live worker is busy on another card (send-back 1)', async (t) => {
  const hive = await setup(t, { live: ['w1'], unavailable: [] }, readyCard());
  hive.writeTasks([readyCard(), { id: 'c-other', title: 'Other', status: 'doing', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: 'w1' }]);
  hive.startOrRequeueTodoCard('c-789', 'w1');
  assert.equal(hive.tasks().tasks.find((x) => x.id === 'c-789').assignee, 'w1');
});
