'use strict';

// Card 851: a pool card whose owner has a finish_card done waiting in its outbox is not reclaimed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-12T06:00:00Z';
const card = (id, assignee) => ({
  id, title: id, status: 'doing', dependsOn: [], priority: 'medium', createdAt: NOW, project: 'PokeCamp', kind: 'code',
  assignment: 'pool', assignee, claimId: 'c-' + id, claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW, branch: assignee + '/' + id
});

async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-reclaim-851-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => []);
  hive.setAgentOff((id) => id === 'w1');
  hive.writeTasks(tasks);
  return { hive, home, get: (id) => hive.tasks().tasks.find((x) => x.id === id) };
}

test('an owner with an unrouted done in its outbox keeps the card', async (t) => {
  const { hive, get } = await floor(t, [card('c1', 'w1'), card('c2', 'w1')]);
  const outbox = path.join(hive.agentDir('w1'), 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, '1797263985644-000003-done-c1.json');
  fs.writeFileSync(file, JSON.stringify({ to: 'god-1', act: 'done', subject: 'c1', taskId: 'c1', body: 'finished' }));
  const released = hive.reclaimUnavailablePoolCards();
  // the done is routed (leaves the outbox) before the card could change hands; the old owner is not displaced by it
  assert.equal(fs.existsSync(file), false, 'the done was routed out of the outbox');
  assert.ok(!released.includes('c1'), 'c1 is not reclaimed on the pass that routed its done');
  assert.equal(get('c1').assignee, 'w1');
  assert.equal(get('c1').status, 'doing');
  assert.equal(get('c2').assignee, '');
});
test('reclaim judges the ledger the drain left: a held done keeps its note and status, other edits survive', async (t) => {
  const { hive, get } = await floor(t, [card('c1', 'w1'), card('c2', 'w1')]);
  const outbox = path.join(hive.agentDir('w1'), 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, '1797263985644-000003-done-c1.json'), JSON.stringify({ to: 'god-1', act: 'done', subject: 'c1', taskId: 'c1', body: 'finished' }));
  let drains = 0;
  // a gate holds c1's done: the drain notes it and parks the card, and also edits c2
  hive.drainOutboxes = () => {
    drains++;
    const tasks = hive.tasks().tasks.map((c) => c.id === 'c1' ? { ...c, status: 'blocked', notes: 'done held during a base check' }
      : c.id === 'c2' ? { ...c, notes: 'drain note on c2' } : c);
    hive.writeTasks(tasks);
    return 0;
  };
  const released = hive.reclaimUnavailablePoolCards();
  assert.equal(drains, 1, 'the outbox is drained once, before the plan');
  assert.deepEqual(released, ['c2']);
  assert.equal(get('c1').status, 'blocked', 'the drain-set status survives');
  assert.equal(get('c1').assignee, 'w1');
  assert.equal(get('c1').notes, 'done held during a base check', 'the drain note survives');
  assert.equal(get('c2').status, 'todo');
  assert.equal(get('c2').assignee, '');
  assert.match(get('c2').notes, /drain note on c2/, 'reclaim writes only its own fields onto the post-drain card');
  assert.match(get('c2').notes, /re-queued to pool: w1/);
});

test('with no done in any outbox reclaim does not drain', async (t) => {
  const { hive, get } = await floor(t, [card('c2', 'w1')]);
  let drains = 0;
  hive.drainOutboxes = () => { drains++; return 0; };
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), ['c2']);
  assert.equal(drains, 0);
  assert.equal(get('c2').status, 'todo');
});
