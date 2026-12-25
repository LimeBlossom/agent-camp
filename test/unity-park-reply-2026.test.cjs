'use strict';
// Card task-20261223233239-697: a Unity park is one visible state. The task-patch reply says the card stays doing,
// hive-card shows the park only while the broker still holds its request, and the refusal names only dropping status.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-23T18:00:00Z';
const PARK_AT = '2026-12-23T23:58:00Z'; // 17:58 CST

async function hiveHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-park-')));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', role: 'orchestrator', provider: 'claude', isGod: true, cwd: home });
  await hive.ensureAgent({ id: 'grook', name: 'Grook', role: 'worker', provider: 'claude', cwd: home });
  return { home, hive, root: path.join(home, 'hive') };
}

function queueRequest(root, cardId, dir = 'unity-requests') {
  const d = path.join(root, 'agents', 'grook', dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'req-' + cardId + '.json'), JSON.stringify({ cardId, executeMethod: 'X.Y.Z' }), 'utf8');
}

test('C: a refused waitingOn "unity" with status says to drop status only, never to send blocked', () => {
  const res = planTaskMessage({ sender: 'grook', isBoss: false, act: 'task-patch',
    body: { id: 'c1', waitingOn: 'unity', status: 'doing' },
    tasks: [{ id: 'c1', status: 'doing', assignee: 'grook', dependsOn: [] }], now: NOW, unityInFlight: () => true });
  assert.equal(res.ok, false);
  assert.match(res.reason, /drop status "doing" from the patch/);
  assert.doesNotMatch(res.reason, /send status/);
  assert.doesNotMatch(res.reason, /"blocked"/);
});

test('A: a worker park reply says the card stays doing and needs no re-park', async (t) => {
  const { hive } = await hiveHome(t);
  hive.writeTasks([{ id: 'c1', title: 'Card c1', status: 'doing', assignee: 'grook', dependsOn: [], createdAt: NOW, updatedAt: NOW }]);
  queueRequest(hive.root(), 'c1');
  const out = await hive.applyTaskMessage('grook', 'task-patch', { id: 'c1', waitingOn: 'unity', notesAppend: 'run queued' }, true);
  assert.equal(out.ok, true, out.reason);
  assert.match(out.note ?? '', /stays doing/);
  assert.match(out.note ?? '', /no re-park is needed/);
  assert.ok(hive.cardRecord('c1').unityBroker, 'the park is recorded');
  assert.equal(hive.cardRecord('c1').status, 'doing');
});

function runCard(root, id) {
  const bin = path.join(root, 'bin', 'runtime', 'hive-card');
  return spawnSync(bin, [id], { encoding: 'utf8', env: { ...process.env, HIVE_ROOT: root } });
}

test('B: hive-card shows the park while the broker holds its request, and not once it is gone', async (t) => {
  const { hive, root } = await hiveHome(t);
  hive.writeTasks([{ id: 'c1', title: 'Card c1', status: 'doing', assignee: 'grook', dependsOn: [], createdAt: NOW, updatedAt: NOW, unityBroker: { at: PARK_AT } }]);
  const gone = runCard(root, 'c1');
  assert.equal(gone.status, 0, gone.stderr);
  assert.doesNotMatch(gone.stdout, /parked on a Unity run/);
  assert.doesNotMatch(gone.stdout, /unityBroker/, 'the park is not listed under left out');

  queueRequest(root, 'c1');
  const live = runCard(root, 'c1');
  assert.match(live.stdout, /parked on a Unity run since 17:58 CST/);
  assert.doesNotMatch(live.stdout, /unityBroker/);
});

test('D: a todo card parked on a Unity run keeps todo, and the reply names todo', async (t) => {
  const { hive, root } = await hiveHome(t);
  hive.writeTasks([{ id: 'c4', title: 'Card c4', status: 'todo', assignee: 'grook', dependsOn: [], createdAt: NOW, updatedAt: NOW }]);
  queueRequest(root, 'c4');
  const out = await hive.applyTaskMessage('grook', 'task-patch', { id: 'c4', waitingOn: 'unity', notesAppend: 'run queued' }, true);
  assert.equal(out.ok, true, out.reason);
  assert.match(out.note ?? '', /stays todo/);
  assert.doesNotMatch(out.note ?? '', /stays doing/);
  assert.equal(hive.cardRecord('c4').status, 'todo');
  assert.ok(hive.cardRecord('c4').unityBroker, 'the park is recorded');
});

test('E: hive-card shows the park for a job request, a running job request, and a card released to the pool', async (t) => {
  const { hive, root } = await hiveHome(t);
  hive.writeTasks([
    { id: 'j1', title: 'Card j1', status: 'doing', assignee: 'grook', dependsOn: [], createdAt: NOW, updatedAt: NOW, unityBroker: { at: PARK_AT } },
    { id: 'j2', title: 'Card j2', status: 'doing', assignee: 'grook', dependsOn: [], createdAt: NOW, updatedAt: NOW, unityBroker: { at: PARK_AT } },
    { id: 'r1', title: 'Card r1', status: 'todo', assignee: '', releasedBy: 'grook', dependsOn: [], createdAt: NOW, updatedAt: NOW, unityBroker: { at: PARK_AT } },
  ]);
  queueRequest(root, 'j1', 'job-requests');
  queueRequest(root, 'j2', path.join('job-requests', '.running'));
  queueRequest(root, 'r1');
  assert.match(runCard(root, 'j1').stdout, /parked on a Unity run since 17:58 CST/);
  assert.match(runCard(root, 'j2').stdout, /parked on a Unity run since 17:58 CST/);
  assert.match(runCard(root, 'r1').stdout, /parked on a Unity run since 17:58 CST/);
});

test('F: hive-card names the zone for the date itself (CDT in summer)', async (t) => {
  const { hive, root } = await hiveHome(t);
  hive.writeTasks([{ id: 'c5', title: 'Card c5', status: 'doing', assignee: 'grook', dependsOn: [], createdAt: NOW, updatedAt: NOW, unityBroker: { at: '2026-07-15T22:58:00Z' } }]);
  queueRequest(root, 'c5');
  assert.match(runCard(root, 'c5').stdout, /parked on a Unity run since 17:58 CDT/);
});
