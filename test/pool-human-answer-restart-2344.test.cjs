'use strict';

// Card task-20261208044923-2344: Lime's answer on a pool card whose owner the harness is restarting on that card
// leaves the card on the owner; a quota-held owner still loses it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-09T06:00:00Z';
const card = (extra = {}) => ({
  id: 'c', title: 'Card c', status: 'doing', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code',
  assignment: 'pool', assignee: 'w1', claimId: 'claim-c', claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW, branch: 'w1/c', ...extra
});

async function floor(t, status) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-answer-2344-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  const state = { held: false, restarting: false };
  hive.setLiveAgentSource(() => []);
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1' && (state.held || state.restarting));
  hive.setPoolOwnerRestartSource((id) => id === 'w1' && state.restarting);
  hive.writeTasks([card({ status })]);
  const read = () => hive.tasks().tasks.find((x) => x.id === 'c');
  return { hive, state, read };
}

for (const status of ['doing', 'todo']) {
  test(`${status}: an answer during the owner's restart keeps the card on the owner`, async (t) => {
    const f = await floor(t, status);
    f.state.restarting = true;
    f.hive.routeHumanAnswer('c', 'Q?', 'A');
    assert.equal(f.read().assignee, 'w1');
    assert.equal(f.read().claimId, 'claim-c');
  });
  test(`${status}: an answer to a quota-held owner still re-queues`, async (t) => {
    const f = await floor(t, status);
    f.state.held = true;
    f.hive.routeHumanAnswer('c', 'Q?', 'A');
    assert.ok(!f.read().assignee);
  });
}
