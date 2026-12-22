'use strict';

// Card 635: a pool release must never leave a unityBroker wait that no run will clear.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-21T07:41:00Z';
const card = (extra = {}) => ({
  id: 'c1', title: 'c1', status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW, project: 'PokeCamp', kind: 'code',
  assignment: 'pool', assignee: 'ada', unityBroker: { at: NOW }, ...extra
});

async function floor(t, tasks, { run = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-broker-wait-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'ada', name: 'Ada', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => []);
  hive.setPoolWorkerUnavailableSource(() => false);
  hive.setAgentOff((id) => id === 'ada');
  hive.setPoolBrokerRunSource((id, cardId) => (typeof run === 'function' ? run(id, cardId) : run));
  hive.writeTasks(tasks);
  const read = () => hive.tasks().tasks.find((x) => x.id === 'c1');
  return { hive, read };
}
const brokerWait = (c) => computeWaitingOn(c, []).some((w) => w.name === 'unity-broker');

test('released todo card loses its wait', async (t) => {
  const f = await floor(t, [card()]);
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c1']);
  assert.equal(f.read().assignee, '');
  assert.equal(brokerWait(f.read()), false);
});

test('doing card released, wait cleared', async (t) => {
  const f = await floor(t, [card({ status: 'doing', openBrokerRequest: true, unityBroker: undefined, claimId: 'x', claimedAt: NOW, claimStartedAt: NOW })]);
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c1']);
  assert.equal(brokerWait(f.read()), false);
});

test('card not released, assignee and wait kept', async (t) => {
  const f = await floor(t, [card()], { run: true });
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.read().assignee, 'ada');
  assert.ok(f.read().unityBroker);
});

test('sweep clears stale wait', async (t) => {
  const f = await floor(t, [card({ assignee: '' })]);
  f.hive.reclaimUnavailablePoolCards();
  assert.equal(brokerWait(f.read()), false);
});

test('parked wait kept', async (t) => {
  const f = await floor(t, [card({ assignee: '', releasedBy: 'ada', workerWait: { kind: 'restart' } })]);
  f.hive.reclaimUnavailablePoolCards();
  assert.equal(brokerWait(f.read()), true);
});

test('requeuePoolCard clears a unityBroker wait and an open broker request', async (t) => {
  const f = await floor(t, [card({ status: 'doing', openBrokerRequest: true })]);
  assert.equal(f.hive.requeuePoolCard('c1', 'declined'), true);
  assert.equal(f.read().status, 'todo');
  assert.equal(f.read().assignee, '');
  assert.equal(brokerWait(f.read()), false);
  assert.equal(f.read().unityBroker, undefined);
  assert.equal(f.read().openBrokerRequest, undefined);
});

test('requeuePoolCard keeps the card on its owner while the owner run is in flight', async (t) => {
  const f = await floor(t, [card()], { run: true });
  assert.equal(f.hive.requeuePoolCard('c1', 'declined'), false);
  assert.equal(f.read().assignee, 'ada');
  assert.ok(f.read().unityBroker);
});

test('sweep keeps an unassigned wait while a run for the card is in flight', async (t) => {
  const f = await floor(t, [card({ assignee: '' })], { run: (id, cardId) => id === '' && cardId === 'c1' });
  f.hive.reclaimUnavailablePoolCards();
  assert.ok(f.read().unityBroker);
});

test('sweep clears an unassigned wait when the in-flight run is for another card', async (t) => {
  const f = await floor(t, [card({ assignee: '' })], { run: (id, cardId) => id === '' && cardId === 'other' });
  f.hive.reclaimUnavailablePoolCards();
  assert.equal(brokerWait(f.read()), false);
});

const entry = { kind: 'unity', id: 'run-old', ok: true };
test('late result after release is not applied', async (t) => {
  const f = await floor(t, [card()]);
  f.hive.reclaimUnavailablePoolCards();
  const before = JSON.stringify(f.read());
  assert.equal(f.hive.recordJobResult({ agentId: 'ada', cardId: 'c1', entry, move: true }), 'not-applied');
  assert.equal(JSON.stringify(f.read()), before);
});

test("old-owner result does not clear new owner's wait", async (t) => {
  const f = await floor(t, [card({ assignee: 'bob' })]);
  assert.equal(f.hive.recordJobResult({ agentId: 'ada', cardId: 'c1', entry, move: true }), 'not-applied');
  assert.equal(f.read().assignee, 'bob');
  assert.ok(f.read().unityBroker);
  assert.equal(f.read().jobResults, undefined);
});
