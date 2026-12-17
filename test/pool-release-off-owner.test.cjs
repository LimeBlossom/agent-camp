'use strict';

// Card camp-release-doing-card-from-off-agent: an owner switched OFF (no credits, no session) runs none of its cards.
// The Boss releases its doing card to the pool in one patch, and the pool sweep returns such a card by itself
// when nothing still runs it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-11T14:52:00Z';
const card = (extra = {}) => ({
  id: 'c1', title: 'c1', status: 'doing', dependsOn: [], priority: 'medium', createdAt: NOW, project: 'PokeCamp', kind: 'code',
  assignment: 'pool', assignee: 'ada', claimId: 'claim-c1', claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW, branch: 'ada/c1', ...extra
});
const patch = (tasks, body, { agentOff, isBoss = true, sender = 'god' } = {}) => planTaskMessage({
  act: 'task-patch', body: { id: 'c1', ...body }, tasks, sender, isBoss, now: NOW,
  knownAgentIds: new Set(['god', 'ada']), bossId: 'god', headOnBranch: () => 'a'.repeat(40),
  poolOwnerSettled: () => 'ada still has a session', ownerQuotaBlocked: () => false, ...(agentOff ? { agentOff } : {})
});
const off = (id) => id === 'ada';

test('the Boss releases a doing card of a switched-off owner to the pool in one patch, with or without status todo', () => {
  for (const body of [{ assignment: 'pool' }, { assignment: 'pool', status: 'todo' }]) {
    const r = patch([card()], body, { agentOff: off });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.patch.status, 'todo');
    assert.equal(r.patch.assignee, '');
  }
});

test('a doing card of an owner that is not switched off is still refused', () => {
  const r = patch([card()], { assignment: 'pool', status: 'todo' }, { agentOff: () => false });
  assert.equal(r.ok, false);
  assert.match(r.reason, /doing/);
});

test('a switched-off owner does not let a non-Boss sender release the doing card', () => {
  const r = patch([card()], { assignment: 'pool', status: 'todo' }, { agentOff: off, isBoss: false, sender: 'ada' });
  assert.equal(r.ok, false);
});

test('a switched-off owner does not let the Boss release into a status other than todo', () => {
  const r = patch([card()], { assignment: 'pool', status: 'done' }, { agentOff: off });
  assert.equal(r.ok, false);
});

async function floor(t, { live = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-off-owner-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'ada', name: 'Ada', provider: 'claude', cwd: home, role: 'Developer' });
  const state = { off: true, live };
  hive.setLiveAgentSource(() => state.live);
  hive.setPoolWorkerUnavailableSource(() => false);
  hive.setAgentOff((id) => id === 'ada' && state.off);
  hive.writeTasks([card()]);
  const read = () => hive.tasks().tasks.find((x) => x.id === 'c1');
  const requeues = async () => {
    await hive.flushWrites();
    const file = path.join(hive.root(), 'log.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'pool-requeue') : [];
  };
  return { hive, state, read, requeues };
}

// The sweep itself lives in src/main/hivePool.ts (already on lime/local); these tests pin it.
test('the pool sweep returns a doing pool card whose owner is switched off with no live process', async (t) => {
  const f = await floor(t);
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c1']);
  assert.equal(f.read().status, 'todo');
  assert.ok(!f.read().assignee);
  assert.equal(f.read().branch, 'ada/c1');
  assert.match(String(f.read().notes), /switched off/);
  const rows = await f.requeues();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'owner-off');
});

test('the pool sweep keeps a doing card on an owner that is switched on', async (t) => {
  const f = await floor(t);
  f.state.off = false;
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.read().assignee, 'ada');
  assert.equal(f.read().status, 'doing');
});

test('the pool sweep keeps a doing card on a switched-off owner that still has a live process', async (t) => {
  const f = await floor(t, { live: ['ada'] });
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.read().assignee, 'ada');
  assert.equal(f.read().status, 'doing');
});
