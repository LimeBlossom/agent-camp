'use strict';

// Card 790: a Boss-lane rework lifts boss-triage and wakes or re-queues the card; Pichu cannot lift a hold that waits on Pikachu.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { dormantWakeReason } = loadTs('src/shared/dormantWake.ts');

async function floor(t, over = {}, from = 'god-1') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-pool-mode-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.standingDispatcher = from === 'pichu';
  if (hive.standingDispatcher) hive.ensureHive();
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', assignment: 'pool', status: 'todo', bossTriage: { reason: 'cap', at: '2026-12-05T00:00:00Z' }, sendBacks: 5, project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z', ...over }]);
  let n = 0;
  const send = async () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', from, 'outbox', `m${n++}.json`),
      JSON.stringify({ to: 'w1', act: 'request', subject: 'rework', body: 'again', rework: 'c', escalate: false }), 'utf8');
    await hive.routeOnce();
  };
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const ignored = () => (hive.flushWritesSync(), logText(hive).split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((r) => r.kind === 'rework-ignored'));
  return { send, card, ignored, tasks: () => hive.tasks().tasks };
}


test('a Boss rework clears bossTriage on a directly assigned card', async (t) => {
  const f = await floor(t, { assignment: undefined });
  await f.send();
  assert.deepEqual(f.ignored(), []);
  assert.equal(f.card().bossTriage, undefined);
  assert.equal(f.card().status, 'todo');
  assert.ok(dormantWakeReason('w1', f.tasks(), []), 'the assignee has a wake reason again');
});

test('a Boss rework clears bossTriage on a pool card and re-queues it', async (t) => {
  const f = await floor(t);
  await f.send();
  assert.equal(f.card().bossTriage, undefined);
  assert.equal(f.card().status, 'todo');
});

test('a Boss rework of an unowned pool card is accepted and re-queued', async (t) => {
  const f = await floor(t, { assignee: '', preferredAssignee: 'w1' });
  await f.send();
  assert.deepEqual(f.ignored(), []);
  const c = f.card();
  assert.equal(c.status, 'todo');
  assert.equal(c.assignee, '');
  assert.equal(c.preferredAssignee, 'w1');
  assert.equal(c.bossTriage, undefined);
});
test('a Pichu rework of an unowned pool card is accepted and re-queued', async (t) => {
  const f = await floor(t, { assignee: '', preferredAssignee: 'w1', bossTriage: undefined, sendBacks: 0 }, 'pichu');
  await f.send();
  assert.deepEqual(f.ignored(), []);
  const c = f.card();
  assert.equal(c.status, 'todo');
  assert.equal(c.assignee, '');
  assert.equal(c.preferredAssignee, 'w1');
});

test('a Pichu rework of a card held in boss-triage is refused and the hold stays for Pikachu', async (t) => {
  const f = await floor(t, { assignment: undefined }, 'pichu');
  await f.send();
  const [ign] = f.ignored();
  assert.match(ign?.reason ?? '', /Pikachu/);
  assert.notEqual(f.card().bossTriage, undefined);
});

test('boss-rework-clears-triage-790: a Boss rework clears a hold that carries waitingOn', async (t) => {
  const f = await floor(t, { bossTriage: { reason: "the card needs Lime's approval", at: '2026-12-05T00:00:00Z', waitingOn: 'lime' } });
  await f.send();
  assert.equal(f.card().bossTriage, undefined);
  assert.equal(f.card().status, 'todo');
});
