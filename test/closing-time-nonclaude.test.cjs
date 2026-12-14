'use strict';

/**
 * Camp: a Codex or Antigravity worker answers wrap-up like any other worker.
 * The wrap-up order is inbox mail and the ACK is an outbox message; neither
 * depends on the worker's CLI. A live, answerable non-Claude worker is waited
 * on, and counts done only on its own WRAP-UP-ACK.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { ClosingTimeController } = loadTs('src/main/closingTime.ts');
const { DEFAULT_TIMINGS } = loadTs('src/main/timings.ts');

const WORKERS = [
  { id: 'claude-worker', name: 'Bulbasaur', provider: 'claude' },
  { id: 'codex-worker', name: 'Sol', provider: 'codex' },
  { id: 'agy-worker', name: 'Gemma', provider: 'antigravity' }
];
const NON_CLAUDE = ['codex-worker', 'agy-worker'];

async function createRig(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'closing-time-nonclaude-'));
  t.after(() => rmTree(dir));

  const hive = new HiveManager(() => dir);
  await hive.ensureAgent({ id: 'boss', name: 'Boss', provider: 'claude', cwd: dir, isGod: true });
  for (const w of WORKERS) await hive.ensureAgent({ ...w, cwd: dir });
  hive.writeTasks(WORKERS.map((w) => ({ id: `card-${w.id}`, title: `${w.name} work`, assignee: w.id, status: 'doing', dependsOn: [] })));

  const events = [];
  const snapshots = [];
  let concluded = false;
  const providerOf = (id) => WORKERS.find((w) => w.id === id)?.provider ?? 'claude';
  // The app's own status source reports the session's provider with every answer.
  const workerStatus = options.workerStatus ?? ((id) => ({ canAnswer: true, provider: providerOf(id), silentSecAgo: 5 }));

  const ct = new ClosingTimeController(
    hive,
    options.liveAgentIds ?? (() => ['boss', ...WORKERS.map((w) => w.id)]),
    () => ({ send: (channel, data) => { if (channel === 'app:closingTime') events.push(data); } }),
    () => { concluded = true; },
    undefined,
    workerStatus,
    { saveSnapshot: (id) => { snapshots.push(id); } }
  );
  hive.setClosingTimeSource(() => ct.isActive());
  hive.setRoutedObserver((msg, targets) => ct.onRouted(msg, targets));
  t.after(() => ct.cancel());

  const card = (id) => hive.tasks().tasks.find((c) => c.id === `card-${id}`);
  return { hive, ct, events, snapshots, providerOf, card, getConcluded: () => concluded };
}

test('a live, answerable codex and antigravity worker stay pending, not excused', async (t) => {
  const { ct, events, snapshots, card } = await createRig(t);
  assert.equal(ct.start().ok, true);

  for (const id of NON_CLAUDE) {
    assert.equal(ct.isAcked(id), false, `${id} still owes its ACK`);
    assert.equal(card(id).status, 'doing', `${id}'s card is not parked`);
  }
  assert.deepEqual(snapshots, [], 'no worker is snapshotted in place of its own pack-up');

  const ev = events.at(-1);
  assert.equal(ev.acked, 0);
  assert.equal(ev.total, 3);
  assert.deepEqual(ev.excused, [], 'nobody is excused');
  assert.deepEqual(ev.missing.map((m) => m.id).sort(), ['agy-worker', 'claude-worker', 'codex-worker']);
  for (const m of ev.missing) assert.doesNotMatch(m.reason ?? '', /cannot use the wrap-up hooks/);
});

test('the Boss brief does not tell it to skip the non-Claude workers', async (t) => {
  const { ct, hive } = await createRig(t);
  ct.start();
  const brief = hive.inbox('boss').find((m) => /^WRAP UP/.test(m.subject));
  assert.ok(brief, 'the Boss got the wrap-up brief');
  assert.match(brief.body, /Sol \(codex-worker\)/);
  assert.match(brief.body, /Gemma \(agy-worker\)/);
  assert.doesNotMatch(brief.body, /excused, do not wait for it/);
});

test('a provider known only from the registry is not excused either', async (t) => {
  const { ct } = await createRig(t, { workerStatus: () => ({ canAnswer: true }) });
  ct.start();
  for (const id of NON_CLAUDE) assert.equal(ct.isAcked(id), false, `${id} still owes its ACK`);
});

test('a non-Claude worker counts done only on its own ACK, and COMPLETE is refused until then', async (t) => {
  const { ct, hive, getConcluded } = await createRig(t);
  ct.start();
  ct.onRouted({ from: 'claude-worker', subject: 'WRAP-UP-ACK' }, ['boss']);

  ct.onRouted({ from: 'boss', subject: 'WRAP-UP-COMPLETE' }, ['human']);
  assert.equal(getConcluded(), false, 'the floor stays open while codex and antigravity owe an ACK');
  const refusal = hive.inbox('boss').find((m) => m.subject.includes('conclusion rejected'));
  assert.ok(refusal, 'the Boss is told who is missing');
  assert.match(refusal.body, /Sol/);
  assert.match(refusal.body, /Gemma/);

  ct.onRouted({ from: 'codex-worker', subject: 'CLOSING-TIME-ACK' }, ['boss']);
  assert.equal(ct.isAcked('codex-worker'), true);
  assert.equal(ct.isAcked('agy-worker'), false);
  ct.onRouted({ from: 'boss', subject: 'WRAP-UP-COMPLETE' }, ['human']);
  assert.equal(getConcluded(), false, 'antigravity still owes its ACK');

  ct.onRouted({ from: 'agy-worker', subject: 'CLOSING-TIME-ACK' }, ['boss']);
  assert.equal(ct.isAcked('agy-worker'), true);
  ct.onRouted({ from: 'boss', subject: 'WRAP-UP-COMPLETE' }, ['human']);
  assert.equal(getConcluded(), true, 'all three ACKed, so the floor closes');
});

test('a silent non-Claude worker falls through to the wrap-up deadline, named as missing', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { ct, events, card, getConcluded } = await createRig(t);
  ct.start();
  ct.onRouted({ from: 'claude-worker', subject: 'WRAP-UP-ACK' }, ['boss']);
  ct.onRouted({ from: 'agy-worker', subject: 'WRAP-UP-ACK' }, ['boss']);

  t.mock.timers.tick(DEFAULT_TIMINGS.closingTimeoutMs - 1000);
  assert.equal(getConcluded(), false, 'the deadline has not passed');
  t.mock.timers.tick(2000);

  assert.equal(getConcluded(), true, 'the deadline closes the floor');
  const timeout = events.find((e) => e.phase === 'timeout');
  assert.deepEqual(timeout.missing.map((m) => m.id), ['codex-worker']);
  assert.equal(ct.isAcked('codex-worker'), false, 'no ACK is invented for it');
  assert.equal(card('codex-worker').status, 'doing', 'its card is not parked as if it could not answer');
});

test('the real excuses still apply to non-Claude workers: no live process, quota, archived', async (t) => {
  const rig = await createRig(t, {
    liveAgentIds: () => ['boss', 'claude-worker', 'agy-worker'],
    workerStatus: (id) => (id === 'agy-worker'
      ? { canAnswer: false, provider: 'antigravity', reason: 'out of usage quota' }
      : { canAnswer: true, provider: id === 'codex-worker' ? 'codex' : 'claude' })
  });
  const { ct, events, card, snapshots } = rig;
  ct.start();

  assert.equal(ct.isAcked('codex-worker'), true, 'no live process: counted done');
  assert.ok(card('codex-worker').parkedAt, 'its card is parked');
  assert.deepEqual(snapshots, ['codex-worker']);
  assert.equal(ct.isAcked('agy-worker'), true, 'quota-held: counted done');
  assert.equal(card('agy-worker').status, 'doing', 'a quota-held worker keeps its card');
  assert.equal(ct.isAcked('claude-worker'), false);

  const reasons = Object.fromEntries(events.at(-1).excused.map((e) => [e.id, e.reason]));
  assert.deepEqual(reasons, { 'codex-worker': 'no live process', 'agy-worker': 'out of usage quota' });
});

test('an archived non-Claude worker is not waited on', async (t) => {
  const { ct, hive, getConcluded } = await createRig(t);
  hive.setDormancy({ dormant: [], archived: ['codex-worker'] }, { caller: 'beat:dormancy-plan', reason: 'test fixture' });
  assert.equal(hive.registry().agents['codex-worker'].archived, true);
  ct.start();
  ct.onRouted({ from: 'claude-worker', subject: 'WRAP-UP-ACK' }, ['boss']);
  ct.onRouted({ from: 'agy-worker', subject: 'WRAP-UP-ACK' }, ['boss']);
  ct.onRouted({ from: 'boss', subject: 'WRAP-UP-COMPLETE' }, ['human']);
  assert.equal(getConcluded(), true, 'the archived codex worker does not hold the floor');
});
