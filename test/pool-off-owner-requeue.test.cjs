'use strict';

// A pool worker that nothing can launch (agentOff: an SDK worker whose credit is exhausted)
// gives its doing pool cards back to the pool, like an archived or held one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-12T06:00:00Z';

function card(id, assignee, extra = {}) {
  return {
    id, title: `Card ${id}`, status: 'doing', dependsOn: [], priority: 'medium', createdAt: NOW,
    project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee,
    claimId: `claim-${id}`, claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW,
    branch: `${assignee}/${id}`, ...extra
  };
}

async function floor(t, tasks, off) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-off-owner-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => []);
  hive.setAgentOff((id) => off.includes(id));
  hive.writeTasks(tasks);
  return { hive, get: (id) => hive.tasks().tasks.find((x) => x.id === id) };
}

test('a switched-off owner releases its doing pool card, keeping the branch', async (t) => {
  const { hive, get } = await floor(t, [card('c1', 'w1'), card('c2', 'w2')], ['w1']);
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), ['c1']);
  const c1 = get('c1');
  assert.equal(c1.status, 'todo');
  assert.equal(c1.assignee, '');
  assert.equal(c1.claimId, undefined);
  assert.equal(c1.branch, 'w1/c1');
  assert.match(c1.notes, /w1 switched off while doing/);
  assert.equal(get('c2').assignee, 'w2', 'an owner that can launch keeps its card');
});

test('a switched-off owner keeps a card whose done awaits review or merge', async (t) => {
  const waiting = card('c3', 'w1', { review: { by: 'rowlet', stage: 'reviewer' }, verifying: { branch: 'w1/c3', since: NOW } });
  const { hive, get } = await floor(t, [waiting], ['w1']);
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
  // Card 3523: the hand-off released the assignee; the author stays on handedOff.by and nothing reclaims the card.
  assert.ok(!get('c3').assignee);
  assert.equal(get('c3').handedOff?.by, 'w1');
});

test('a switched-off assignee releases its todo pool card', async (t) => {
  const { hive, get } = await floor(t, [card('c4', 'w1', { status: 'todo', claimStartedAt: undefined })], ['w1']);
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), ['c4']);
  assert.equal(get('c4').assignee, '');
});
