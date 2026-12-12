'use strict';

// Boss interrupt routing (card task-20261207-boss-interrupt): the harness re-checks a
// queued interrupt-agent, hands it to main, and answers the waiting tool with what
// actually happened. Freeze orders: a Boss (or Lime) edit that freezes a doing card
// tells main to interrupt its assignee.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

async function rig(t, tasks = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-interrupt-route-'));
  const h = new HiveManager(() => home);
  t.after(async () => { await h.flushCommits(); rmTree(home); });
  await h.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await h.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  h.setLiveAgentSource(() => []);
  h.writeTasks(tasks);
  let n = 0;
  const send = async (sender, msg) => {
    const id = 'edit-i' + n++;
    fs.writeFileSync(path.join(home, 'hive', 'agents', sender, 'outbox', id + '.json'), JSON.stringify({ ...msg, receiptId: id }));
    await h.routeOnce();
    await new Promise((r) => setTimeout(r, 40));
    const f = path.join(home, 'hive', 'agents', sender, 'outbox', '.receipts', id + '.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  return { h, home, send };
}

test('Boss interrupt reaches main with the authenticated sender; the receipt carries the real outcome', async (t) => {
  const { h, send } = await rig(t);
  const calls = [];
  assert.equal(typeof h.setInterruptAgentHook, 'function', 'interrupt requests need a harness-to-main hook');
  h.setInterruptAgentHook(async (sender, body) => {
    calls.push({ sender, body });
    return { ok: true, outcome: 'interrupted', delivered: 'prompt', killedPids: [210], detail: 'w1 was mid-turn: Esc sent, 1 command killed, message typed as its next prompt' };
  });
  const r = await send('god-1', { to: 'harness', act: 'interrupt-agent', body: { agentId: 'w1', message: 'Stop the render', killRunning: true } });
  assert.deepEqual(calls, [{ sender: 'god-1', body: { agentId: 'w1', message: 'Stop the render', killRunning: true } }]);
  assert.equal(r.outcome, 'applied');
  assert.equal(r.applied.outcome, 'interrupted');
  assert.deepEqual(r.applied.killedPids, [210]);
  assert.equal(r.applied.delivered, 'prompt');
  assert.match(r.note, /mid-turn/);
});

test('a dormant agent is reported as dormant, not as interrupted', async (t) => {
  const { h, send } = await rig(t);
  h.setInterruptAgentHook(async () => ({ ok: true, outcome: 'dormant', delivered: 'mail', killedPids: [], detail: 'w1 has no live session: message mailed to its inbox' }));
  const r = await send('god-1', { to: 'harness', act: 'interrupt-agent', body: { agentId: 'w1', message: 'Freeze' } });
  assert.equal(r.applied.outcome, 'dormant');
  assert.equal(r.applied.delivered, 'mail');
});

for (const [label, sender, body, why] of [
  ['a worker, even spoofing who', 'w1', { agentId: 'god-1', message: 'stop', who: 'god-1' }, /boss|forbidden/i],
  ['the Boss on itself', 'god-1', { agentId: 'god-1', message: 'stop' }, /itself/i],
  ['an unknown agent', 'god-1', { agentId: 'ghost', message: 'stop' }, /unknown/i],
  ['an empty message', 'god-1', { agentId: 'w1', message: ' ' }, /message/i]
]) {
  test('refused: ' + label, async (t) => {
    const { h, send } = await rig(t);
    const calls = [];
    h.setInterruptAgentHook(async (s, b) => { calls.push(b); return { ok: true, outcome: 'interrupted', killedPids: [] }; });
    const r = await send(sender, { to: 'harness', act: 'interrupt-agent', body });
    assert.deepEqual(calls, []);
    assert.equal(r.outcome, 'refused');
    assert.match(r.reason, why);
  });
}

test('refused: no hook, a failing hook, a throwing hook', async (t) => {
  const { h, send } = await rig(t);
  const body = { agentId: 'w1', message: 'stop' };
  assert.equal((await send('god-1', { to: 'harness', act: 'interrupt-agent', body })).outcome, 'refused');
  h.setInterruptAgentHook(async () => ({ ok: false, error: 'already in progress' }));
  const busy = await send('god-1', { to: 'harness', act: 'interrupt-agent', body });
  assert.equal(busy.outcome, 'refused');
  assert.match(busy.reason, /already in progress/);
  h.setInterruptAgentHook(async () => { throw new Error('kaboom'); });
  const thrown = await send('god-1', { to: 'harness', act: 'interrupt-agent', body });
  assert.equal(thrown.outcome, 'refused');
  assert.match(thrown.reason, /kaboom/);
});

const CARDS = () => [
  { id: 'c', title: 'Long render', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-07T00:00:00Z' },
  { id: 'gate', title: 'Restart fix', status: 'todo', dependsOn: [], createdAt: '2026-12-07T00:00:00Z' }
];

function freezeRig(h) {
  const orders = [];
  assert.equal(typeof h.setFreezeInterruptHook, 'function', 'freeze orders need a harness-to-main hook');
  h.setFreezeInterruptHook((order) => { orders.push(order); });
  return orders;
}

test('freeze: a Boss freeze (unfinished dependsOn, back to todo) on a doing card interrupts its assignee with the reason', async (t) => {
  const { h, send } = await rig(t, CARDS());
  const orders = freezeRig(h);
  const r = await send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', dependsOn: ['gate'], status: 'todo', notesAppend: 'FREEZE (Lime 12-07): waits on the restart-fix gate.' } });
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  assert.equal(orders.length, 1, JSON.stringify(orders));
  assert.equal(orders[0].agentId, 'w1');
  assert.equal(orders[0].cardId, 'c');
  assert.match(orders[0].reason, /gate/);
  assert.match(orders[0].reason, /FREEZE \(Lime 12-07\)/);
});

test('freeze: a Boss patch moving a doing card to todo interrupts its assignee', async (t) => {
  const { h, send } = await rig(t, CARDS());
  const orders = freezeRig(h);
  await send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo' } });
  assert.equal(orders.length, 1);
  assert.match(orders[0].reason, /todo/);
});

test('freeze: the agent moving its own card, a non-Boss worker patching another agent card, or a Boss note alone, interrupts nobody', async (t) => {
  const { h, home, send } = await rig(t, CARDS());
  await h.ensureAgent({ id: 'w2', name: 'OtherWorker', provider: 'claude', cwd: home });
  const orders = freezeRig(h);
  await send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', notesAppend: 'keep going' } });
  const r1 = await send('w2', { to: 'harness', act: 'task-patch', body: { id: 'c', dependsOn: ['gate'], status: 'todo' } });
  assert.equal(r1.outcome, 'refused');
  const r2 = await send('w2', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo' } });
  assert.equal(r2.outcome, 'refused');
  assert.deepEqual(orders, [], 'a non-Boss worker task-patch on another worker doing card must not trigger a freeze interrupt');
  h.patchTask('c', { status: 'todo' }, { actor: 'w2' });
  h.patchTask('c', { status: 'doing' });
  h.patchTask('c', { dependsOn: ['gate'] }, { actor: 'w2' });
  assert.deepEqual(orders, [], 'patchTask must not trigger freezeOrder for a non-Boss/non-Lime actor even if the patch applies');
  h.patchTask('c', { status: 'doing', dependsOn: [] });
  await send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo' } });
  assert.deepEqual(orders, []);
});

test('freeze: Lime moving a doing card off doing in Camp interrupts; the harness own moves do not', async (t) => {
  const { h } = await rig(t, CARDS());
  const orders = freezeRig(h);
  h.patchTask('c', { status: 'blocked' });
  assert.deepEqual(orders, [], 'an internal move (no actor) is not a stop order');
  h.patchTask('c', { status: 'doing' });
  h.patchTask('c', { status: 'todo' }, { actor: 'lime' });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].agentId, 'w1');
});

test('the UI card edit passes Lime as the actor', () => {
  const src = fs.readFileSync('src/main/index.ts', 'utf8');
  const handler = src.slice(src.indexOf("ipcMain.handle('hive:patchTask'"), src.indexOf("ipcMain.handle('hive:patchTask'") + 600);
  assert.match(handler, /actor: 'lime'/);
});
