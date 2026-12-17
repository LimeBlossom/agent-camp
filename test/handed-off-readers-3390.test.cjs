'use strict';

/**
 * Card task-20261213-3390-readers: the readers that decide whether a worker is busy treat a handed-off card
 * (testsReady then:handoff, a done awaiting review, merge suite or merge ask, a handedOff stamp, or a park) as not holding
 * its worker. writeTasks stores such a card as todo (card 3390, writers), so a raw doing one is fed straight to each
 * reader: a ledger read before the startup migration still says doing. Each test calls the real reader.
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
const { HookServer } = loadTs('src/main/hooks.ts');
const { unstartedTodoCardIds } = loadTs('src/main/stallLadder.ts');
const { heldCards, holdsWorker, poolClaimsOf } = loadTs('src/shared/settleHandoff.ts');

const ROOT = path.join(__dirname, '..');
const T0 = '2026-12-13T10:00:00.000Z';
const SHA = '9bf95ba76db6f1f795e164778cffb0a443ff0f46';

/** Every shape of a hand-off the design table on 3390 names, each on a raw doing card. */
const HANDED_OFF = {
  'testsReady then:handoff': { testsReady: { head: SHA, then: 'handoff' }, review: { head: SHA, requestedAt: T0 } },
  'done awaiting review': { doneAt: T0, review: { requestedAt: T0 } },
  'merge suite': { doneAt: T0, verifying: { since: T0 } },
  'merge ask': { doneAt: T0, approveAction: { type: 'merge', head: SHA } },
  'handedOff stamp': { handedOff: { at: T0, by: 'w1' } },
  'parked': { workerWait: { kind: 'card', id: 'other' } }
};

const card = (id, assignee, extra = {}) => ({ id, title: id, status: 'doing', assignee, dependsOn: [], startedAt: T0, ...extra });

async function floor(t, ledger) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3390-readers-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'boss', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'W1', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'W2', provider: 'claude', cwd: home });
  const real = hive.tasks.bind(hive);
  hive.tasks = () => ({ ...real(), tasks: ledger });
  return hive;
}

test('holdsWorker: a doing card holds its worker unless it is handed off; a merge ask held for a rebase is live work', () => {
  assert.equal(holdsWorker(card('a', 'w1')), true);
  for (const [name, extra] of Object.entries(HANDED_OFF)) assert.equal(holdsWorker(card('a', 'w1', extra)), false, name);
  assert.equal(holdsWorker(card('a', 'w1', { approveAction: { type: 'merge', pendingRebase: true } })), true, 'rebase is the worker\'s own work');
  assert.equal(holdsWorker(card('a', 'w1', { status: 'todo' })), false);
});

test('agentAtRest: reads heldCards, so a handed-off doing card leaves its worker at rest', () => {
  for (const [name, extra] of Object.entries(HANDED_OFF)) assert.deepEqual(heldCards('w1', [card('a', 'w1', extra)]), [], name);
  assert.deepEqual(heldCards('w1', [card('a', 'w1'), card('b', 'w2')]).map((c) => c.id), ['a']);
  assert.deepEqual(heldCards('w1', [card('a', 'w1', { backloggedAt: T0 })]), [], 'backlogged stays excluded');
  // mainStall.ts registers IPC handlers at load, so the wiring is read from source.
  const src = fs.readFileSync(path.join(ROOT, 'src/main/mainStall.ts'), 'utf8');
  assert.match(src, /export function agentAtRest[^\n]*\n\s*return todoNudger\.atRest\(agentId, heldCards\(agentId, tasks\)\.length > 0\);/);
});

test('closingTime: a worker idle at its prompt whose only doing card is handed off has nothing to save', async (t) => {
  for (const [name, extra] of Object.entries(HANDED_OFF)) {
    const hive = await floor(t, [card('a', 'w1', extra), card('b', 'w2')]);
    const events = [];
    const ct = new ClosingTimeController(hive, () => ['boss', 'w1', 'w2'],
      () => ({ send: (ch, ev) => { if (ch === 'app:closingTime') events.push(ev); } }), () => {},
      { unhalt() {}, steer() {}, clearSteers() {} }, () => ({ canAnswer: true, idle: true }));
    t.after(() => ct.cancel());
    assert.equal(ct.start().ok, true, name);
    const ev = events[events.length - 1];
    assert.deepEqual(ev.missing.map((w) => w.id), ['w2'], name + ': only the worker with live work is waited on');
    assert.match(ev.excused.find((w) => w.id === 'w1').reason, /idle, no doing card/, name);
    ct.cancel();
  }
});

test('closingTime idleParkable counts held cards, not raw doing', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/mainPool.ts'), 'utf8');
  assert.match(src, /doingCards: f\.cards\.filter\(holdsWorker\)\.length/);
});

test('freeWorkerFor: a worker whose only doing card is handed off is free to take over', async (t) => {
  for (const [name, extra] of Object.entries(HANDED_OFF)) {
    const ledger = [card('a', 'w1', extra), card('b', 'w2')];
    const hive = await floor(t, ledger);
    assert.equal(hive.freeWorkerFor(ledger, 'x')?.id, 'w1', name);
  }
  const busy = [card('a', 'w1'), card('b', 'w2')];
  assert.equal((await floor(t, busy)).freeWorkerFor(busy, 'x'), undefined, 'live doing cards still hold both');
});

test('poolClaims: a handed-off card that kept a shared claim is not its worker\'s pool claim', () => {
  const claim = { assignment: 'pool', status: 'todo', claimId: 'batch-1', claimedAt: T0 };
  const tasks = [
    card('a', 'w1', { ...claim, handedOff: { at: T0, by: 'w1' }, review: { requestedAt: T0 } }),
    card('b', 'w2', claim),
    card('c', 'w2', { ...claim, status: 'todo', workerWait: { kind: 'card', id: 'b' } })
  ];
  assert.deepEqual([...poolClaimsOf(tasks)], [['w2', 'b']]);
});

test('unstartedTodoCardIds: the stall ladder never releases a handed-off todo card to the pool', () => {
  for (const [name, extra] of Object.entries(HANDED_OFF)) {
    const t = { ...card('a', 'w1', extra), status: 'todo', startedAt: undefined };
    assert.deepEqual(unstartedTodoCardIds('w1', [t], new Set()), [], name);
  }
  assert.deepEqual(unstartedTodoCardIds('w1', [{ ...card('a', 'w1'), status: 'todo', startedAt: undefined }], new Set()), ['a']);
});

test('jailAllow: a handed-off card gives its worker neither its netAllow nor the judge hosts', async (t) => {
  for (const [name, extra] of Object.entries(HANDED_OFF)) {
    const hive = await floor(t, [card('a', 'w1', { ...extra, kind: 'art', netAllow: ['cdn.example.com'] })]);
    const server = new HookServer(hive, () => null, () => ({ notifications: false, sandboxedAgents: ['w1'] }));
    assert.deepEqual(server.jailAllow('w1'), { allow: [], taskId: '(no doing card)' }, name);
  }
  const hive = await floor(t, [card('a', 'w1', { netAllow: ['cdn.example.com'] })]);
  const server = new HookServer(hive, () => null, () => ({ notifications: false, sandboxedAgents: ['w1'] }));
  assert.deepEqual(server.jailAllow('w1'), { allow: ['cdn.example.com'], taskId: 'a' });
});
