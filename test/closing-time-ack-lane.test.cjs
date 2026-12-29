'use strict';

// A worker's WRAP-UP-ACK counts whichever Boss lane took it. A worker's inform
// is routed to the dispatcher (Pichu); a request or propose goes to the god.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { ClosingTimeController } = loadTs('src/main/closingTime.ts');

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const BOSS = 'god-1';
const PICHU = 'pichu';
const WORKER = 'snivy';
const WORKER_B = 'oshawott';
const ACK_BODY = 'Parked my work-in-progress and saved memory.md.';

async function floor(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wrapup-ack-lane-'));
  const hive = new HiveManager(() => home);
  fs.mkdirSync(hive.root(), { recursive: true });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'Studio', repo: null }]));
  await hive.ensureAgent({ id: BOSS, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: PICHU, name: 'Pichu', provider: 'claude', cwd: home, isDispatcher: true });
  for (const id of [WORKER, WORKER_B]) {
    await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: home });
  }
  const live = new Set([BOSS, PICHU, WORKER, WORKER_B]);
  const ct = new ClosingTimeController(hive, () => [...live],
    () => ({ send: () => {} }), () => {}, undefined, () => false);
  hive.setLiveAgentSource(() => [...live]);
  hive.setClosingTimeSource(() => ct.isActive());
  hive.setRoutedObserver((msg, targets) => ct.onRouted(msg, targets));
  t.after(() => { ct.cancel(); rmTree(home); });
  return { hive, ct };
}

function ack(hive, from, { act, subject = 'WRAP-UP-ACK', body = ACK_BODY }) {
  return hive.send({ to: 'boss', act, subject, body, created_at: new Date(NOW).toISOString() }, from);
}

test('an inform WRAP-UP-ACK routed to Pichu counts', async (t) => {
  const { hive, ct } = await floor(t);
  assert.equal(ct.start('quit').ok, true);
  const sent = ack(hive, WORKER, { act: 'inform' });
  assert.ok(sent, 'the inform must be delivered');
  assert.equal(ct.isAcked(WORKER), true);
});

test('request and propose WRAP-UP-ACKs still count, once each', async (t) => {
  const { hive, ct } = await floor(t);
  assert.equal(ct.start('quit').ok, true);
  ack(hive, WORKER, { act: 'propose' });
  ack(hive, WORKER_B, { act: 'request' });
  ack(hive, WORKER_B, { act: 'request' });
  assert.equal(ct.isAcked(WORKER), true);
  assert.equal(ct.isAcked(WORKER_B), true);
});

test('an order that only mentions WRAP-UP-ACK later in its subject does not count', async (t) => {
  const { hive, ct } = await floor(t);
  assert.equal(ct.start('quit').ok, true);
  ack(hive, WORKER, { act: 'request', subject: 'Question about the card, reply WRAP-UP-ACK later' });
  assert.equal(ct.isAcked(WORKER), false);
});

test('WRAP-UP-COMPLETE is accepted from the god once every worker has counted', async (t) => {
  const { hive, ct } = await floor(t);
  assert.equal(ct.start('quit').ok, true);
  const complete = { from: BOSS, to: 'human', act: 'inform', subject: 'WRAP-UP-COMPLETE', body: 'All parked.', created_at: new Date(NOW).toISOString() };
  ack(hive, WORKER, { act: 'inform' });
  ct.onRouted(complete, ['human']);
  assert.equal(ct.isConcluded(), false, 'worker B has not acked yet, so COMPLETE is refused');
  ack(hive, WORKER_B, { act: 'inform' });
  // Pichu is on the workers list too (it is a dispatcher, not excluded), so it must ack as well.
  ack(hive, PICHU, { act: 'request' });
  ct.onRouted(complete, ['human']);
  assert.equal(ct.isConcluded(), true);
});
