const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-09T15:00:00Z';

function sentBackCard(extra = {}) {
  return {
    id: 'c-3105', title: 'Sent-back card', status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW,
    project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: 'w1',
    sendBacks: 1, sendBackHistory: [{ answer: 'fix list', when: NOW }],
    ...extra
  };
}

async function setup(t, { live, unavailable }, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-3105-'));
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

test('a sent-back card stays on its live worker while the pool pass finds it "not free" (card 3105)', async (t) => {
  const hive = await setup(t, { live: ['w1'], unavailable: ['w1'] }, sentBackCard());
  hive.reclaimUnavailablePoolCards();
  const c = hive.tasks().tasks.find((x) => x.id === 'c-3105');
  assert.equal(c.assignee, 'w1', 'a worker mid-rework keeps its card');
  assert.equal(c.assignment, 'pool');
});

test('control: a sent-back card of an unavailable worker with no session is still re-queued', async (t) => {
  const hive = await setup(t, { live: [], unavailable: ['w1'] }, sentBackCard());
  hive.reclaimUnavailablePoolCards();
  const c = hive.tasks().tasks.find((x) => x.id === 'c-3105');
  assert.equal(c.assignee, '', 'nobody is working it, so it goes back to the pool');
});
