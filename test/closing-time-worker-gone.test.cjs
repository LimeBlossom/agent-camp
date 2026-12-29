'use strict';
// Card snip-20261223-162209: a worker whose process ends after wrap-up began stayed under
// "Waiting on" until the deadline. It must be excused and its cards parked within seconds.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { ClosingTimeController } = loadTs('src/main/closingTime.ts');

const FEW_SECONDS_MS = 4_000; // far below the wrap-up deadline

async function rig(t, workerStatus = () => ({ canAnswer: true, idle: false })) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-23T16:17:33.000Z') });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'closing-worker-gone-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  await hive.ensureAgent({ id: 'boss', name: 'Boss', provider: 'claude', cwd: dir, isGod: true });
  await hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: dir });
  await hive.ensureAgent({ id: 'bulba', name: 'Bulbasaur', provider: 'claude', cwd: dir });
  hive.writeTasks([
    { id: 'card-sprig', title: 'Sprig work', assignee: 'sprig', status: 'doing', dependsOn: [] },
    { id: 'card-bulba', title: 'Bulba work', assignee: 'bulba', status: 'doing', dependsOn: [] }
  ]);
  const live = new Set(['boss', 'sprig', 'bulba']);
  const events = [];
  let concluded = 0;
  const ct = new ClosingTimeController(hive, () => [...live],
    () => ({ send: (c, d) => { if (c === 'app:closingTime') events.push(d); } }), () => { concluded++; }, undefined, workerStatus);
  hive.setClosingTimeSource(() => ct.isActive());
  t.after(() => ct.cancel(true));
  return {
    hive, ct, live, events,
    concluded: () => concluded,
    card: (id) => hive.tasks().tasks.find((c) => c.id === id),
    ack: (from) => ct.onRouted({ from, subject: 'WRAP-UP-ACK' }, ['boss'])
  };
}

const ids = (list) => list.map((w) => w.id);

test('a worker that loses its process mid-wrap-up is excused and parked without waiting for the deadline', async (t) => {
  const { ct, live, events, concluded, card } = await rig(t);
  assert.equal(ct.start().ok, true);
  assert.deepEqual(ids(events.at(-1).missing).sort(), ['bulba', 'sprig']);
  const before = events.length;

  live.delete('sprig');
  t.mock.timers.tick(FEW_SECONDS_MS);

  assert.equal(events.length, before + 1, 'one progress event, not one per tick');
  const ev = events.at(-1);
  assert.equal(ev.phase, 'progress');
  assert.deepEqual(ids(ev.missing), ['bulba'], 'it leaves Waiting on and the close-without button');
  assert.deepEqual(ids(ev.excused), ['sprig']);
  assert.equal(ev.excused[0].reason, 'no live process');
  assert.equal(ev.acked, 0, 'excused is not confirmed');
  assert.equal(ev.total, 1);
  assert.equal(card('card-sprig').parkedFrom, 'doing');
  assert.ok(card('card-sprig').parkedAt);
  assert.equal(card('card-bulba').parkedAt, undefined);
  assert.equal(concluded(), 0);
});

test('a worker whose terminal is restarted across one watch tick stays waited on', async (t) => {
  const { ct, live, events, concluded, card, ack } = await rig(t);
  ct.start('restart', { resumable: ['boss'] });
  ack('bulba');
  // killPty, then spawnPty under the same id, with one tick landing in between.
  live.delete('sprig');
  t.mock.timers.tick(2_000);
  live.add('sprig');
  t.mock.timers.tick(FEW_SECONDS_MS);
  assert.equal(ct.isAcked('sprig'), false);
  assert.equal(card('card-sprig').parkedAt, undefined);
  assert.equal(concluded(), 0);
  assert.equal(events.filter((e) => e.phase === 'progress' && e.excused?.length).length, 0);
  // A later loss starts counting afresh.
  live.delete('sprig');
  t.mock.timers.tick(2_000);
  assert.equal(ct.isAcked('sprig'), false);
  t.mock.timers.tick(2_000);
  assert.equal(ct.isAcked('sprig'), true);
});

test('a worker archived by its own process exit is still parked, as no live process', async (t) => {
  const { hive, ct, live, events, card } = await rig(t);
  ct.start();
  // teardownPty unmaps the PTY and archives the agent in one call.
  live.delete('sprig');
  assert.equal(hive.archiveOnExit('sprig', { caller: 'pty-exit', reason: 'PTY exited on its own', ptyId: 'p1' }), true);
  t.mock.timers.tick(FEW_SECONDS_MS);
  const ev = events.at(-1);
  assert.deepEqual(ids(ev.missing), ['bulba']);
  assert.deepEqual(ids(ev.excused), ['sprig']);
  assert.equal(ev.excused[0].reason, 'no live process');
  assert.equal(card('card-sprig').parkedFrom, 'doing');
  assert.ok(card('card-sprig').parkedAt);
});

test('cancel returns a card parked mid-run to todo', async (t) => {
  const { ct, live, card } = await rig(t);
  ct.start();
  live.delete('sprig');
  t.mock.timers.tick(FEW_SECONDS_MS);
  assert.ok(card('card-sprig').parkedAt);
  assert.equal(ct.cancel(), true);
  assert.equal(card('card-sprig').status, 'todo');
  assert.equal(card('card-sprig').parkedAt, undefined);
});

test('a worker that ACKed before its process ended stays confirmed and keeps its card', async (t) => {
  const { ct, live, events, card, ack } = await rig(t);
  ct.start();
  ack('sprig');
  live.delete('sprig');
  live.delete('bulba');
  t.mock.timers.tick(FEW_SECONDS_MS);
  const ev = events.at(-1);
  assert.deepEqual(ids(ev.excused), ['bulba']);
  assert.equal(ev.acked, 1);
  assert.equal(ev.total, 1);
  assert.equal(card('card-sprig').parkedAt, undefined);
});

for (const [name, status] of [
  ['stalled', { canAnswer: false, stalled: true, reason: 'STALLED' }],
  ['quota-held', { canAnswer: false, reason: 'out of usage quota' }],
  ['idle', { canAnswer: false, idle: true, reason: 'idle, no doing card' }]
]) {
  test(`a ${name} worker with a live process is not excused mid-run`, async (t) => {
    let current = { canAnswer: true, idle: false };
    const { ct, events, card } = await rig(t, (id) => (id === 'sprig' ? current : { canAnswer: true, idle: false }));
    ct.start();
    const before = events.length;
    current = status;
    t.mock.timers.tick(FEW_SECONDS_MS);
    assert.equal(events.length, before);
    assert.equal(ct.isAcked('sprig'), false);
    assert.equal(card('card-sprig').parkedAt, undefined);
  });
}

test('last pending worker gone: a Boss that runs the wrap-up still has to conclude it', async (t) => {
  const { ct, live, concluded, ack } = await rig(t);
  ct.start();
  ack('bulba');
  live.delete('sprig');
  t.mock.timers.tick(FEW_SECONDS_MS);
  assert.equal(ct.isAcked('sprig'), true);
  assert.equal(concluded(), 0, 'same as when the last ACK arrives');
  ct.onRouted({ from: 'boss', subject: 'WRAP-UP-COMPLETE' }, ['human']);
  assert.equal(concluded(), 1);
});

test('last pending worker gone: the wrap-up concludes once when the harness collects the ACKs', async (t) => {
  const { ct, live, events, concluded, card, ack } = await rig(t);
  ct.start('restart', { resumable: ['boss'] });
  ack('bulba');
  assert.equal(concluded(), 0);
  live.delete('sprig');
  t.mock.timers.tick(FEW_SECONDS_MS);
  assert.equal(concluded(), 1);
  assert.equal(events.at(-1).phase, 'complete');
  assert.ok(card('card-sprig').parkedAt);
});
