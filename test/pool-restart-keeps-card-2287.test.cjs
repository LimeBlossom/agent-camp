'use strict';

// A doing pool card stays on its owner while the harness restarts that owner on it (rework, checkpoint, model switch);
// a real quota hold still re-queues the card.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-07T06:00:00Z';
const card = (extra = {}) => ({
  id: 'c', title: 'Card c', status: 'doing', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code',
  assignment: 'pool', assignee: 'w1', claimId: 'claim-c', claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW, branch: 'w1/c', ...extra
});

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-restart-2287-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  const state = { held: false, restarting: false };
  hive.setLiveAgentSource(() => []);
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1' && (state.held || state.restarting));
  hive.setPoolOwnerRestartSource((id) => id === 'w1' && state.restarting);
  hive.writeTasks([card()]);
  const read = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const requeues = async () => {
    await hive.flushWrites();
    const file = path.join(hive.root(), 'log.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'pool-requeue') : [];
  };
  return { hive, state, read, requeues };
}

test('a restart of the owner on its own card does not re-queue the card', async (t) => {
  const f = await floor(t);
  f.state.restarting = true;
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.read().assignee, 'w1');
  assert.equal(f.read().status, 'doing');
  assert.deepEqual(await f.requeues(), []);
});

test('a quota hold with no restart in flight still re-queues the card', async (t) => {
  const f = await floor(t);
  f.state.held = true;
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c']);
  assert.ok(!f.read().assignee);
  const rows = await f.requeues();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'owner-unavailable');
});

test('a restart that lands while the owner is still quota-held re-queues on the next sweep', async (t) => {
  const f = await floor(t);
  f.state.held = true;
  f.state.restarting = true;
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  f.state.restarting = false;
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c']);
});

test('a held or archived owner is re-queued even mid-restart', async (t) => {
  const f = await floor(t);
  f.state.restarting = true;
  f.hive.setAgentHold('w1', true);
  assert.ok(!f.read().assignee);
});
