'use strict';

// A doing role card (video step) whose owner is unavailable stays on its assignee; a generic one is re-queued.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-11T06:00:00Z';
const card = (extra = {}) => ({
  id: 'c', title: 'Card c', status: 'doing', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code',
  assignment: 'pool', assignee: 'w1', claimId: 'claim-c', claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW, branch: 'w1/c', ...extra
});

async function floor(t, c) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-role-lopaf2-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => []);
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  hive.writeTasks([c]);
  return { hive, read: () => hive.tasks().tasks.find((x) => x.id === 'c') };
}

test('a doing video card of an unavailable owner stays on its assignee', async (t) => {
  const f = await floor(t, card({ kind: 'video' }));
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.read().assignee, 'w1');
  assert.equal(f.read().status, 'doing');
});

test('a doing generic card of an unavailable owner is still re-queued', async (t) => {
  const f = await floor(t, card());
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c']);
  assert.ok(!f.read().assignee);
});
