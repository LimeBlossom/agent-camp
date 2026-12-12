'use strict';

/**
 * A card sent back for another round reaches its worker in a fresh session, never typed into
 * the live one that did the rejected round. Every path ends in hive.setFreshStartHook's callback
 * (main writes the checkpoint handoff from the card and restarts once the terminal is quiet),
 * on every engine: no compaction.
 *
 * Paths:
 *   A. Human ASK answer that unblocks the card (routeHumanAnswer, held-answer release).
 *   B. Someone other than the assignee (the Boss) task-patches the card back to todo from
 *      blocked or doing.
 *   C. A message that sends the card back, from the Boss or a reviewer (a failed Snivy gate):
 *      it carries "rework":"<card-id>". The harness records it on the card (sendBacks,
 *      sendBackHistory, notes with the whole fix list) so the fresh session is seeded from the
 *      card, and delivers nothing (card 2478: work reaches a worker only as a card).
 * In every path a worker busy on another doing card is not restarted, and a dormant worker
 * needs no hook call (its wake is already fresh).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const BASE = { dependsOn: [], createdAt: '2026-11-29T00:00:00Z' };

async function floor(t, { live = ['w1'], cards } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-fresh-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'codex', cwd: home });
  await hive.ensureAgent({ id: 'snivy-1', name: 'Snivy', provider: 'claude', cwd: home });
  const state = { live };
  hive.setLiveAgentSource(() => state.live);
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId, repick) => {
    fresh.push([agentId, cardId, ...(repick === undefined ? [] : [repick])]);
  });
  hive.writeTasks(cards ?? [
    { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', ...BASE, notes: 'BLOCKED: waiting Snivy' }
  ]);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  let n = 0;
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', `m${n++}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { hive, state, fresh, card, send };
}

const FAIL = { to: 'w1', act: 'inform', subject: 'ShellCharger tusks: FAIL (far tusk roots at snout tip)', body: 'Roots sit at the snout tip; move them under the jaw.', escalate: false };

// --- A. Human ASK answer (already fresh; kept so every path has a test) ---

test('A1: a human answer that unblocks the card restarts the live worker fresh on it', async (t) => {
  const { hive, fresh } = await floor(t, { cards: [{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', ...BASE, humanQA: [{ q: 'Pick?', a: 'None of these', answeredAt: 'x' }] }] });
  hive.routeHumanAnswer('c', 'Pick?', 'None of these');
  assert.deepEqual(fresh, [['w1', 'c']]);
});

test('A2: a held answer released when the worker frees up restarts it fresh on that card', async (t) => {
  const { hive, fresh, send } = await floor(t, { cards: [
    { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', ...BASE, humanQA: [{ q: 'Pick?', a: 'None of these', answeredAt: 'x' }] },
    { id: 'other', title: 'Other', assignee: 'w1', status: 'doing', ...BASE, brief: 'b', steps: [{ title: 'work', kind: 'code' }] }
  ] });
  hive.routeHumanAnswer('c', 'Pick?', 'None of these');
  assert.deepEqual(fresh, [], 'held while busy on other');
  send('w1', { to: 'boss', act: 'done', subject: 'other done', body: 'finished', cardId: 'other' });
  assert.deepEqual(fresh, [['w1', 'c']]);
});

// --- B. The Boss sends the card back with a task-patch ---

test('B1: the Boss moving a blocked card back to todo restarts its live worker fresh', async (t) => {
  const { fresh, send, card } = await floor(t);
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo', notesAppend: 'boss: redo the jaw, roots under it' } });
  assert.equal(card('c').status, 'todo');
  assert.deepEqual(fresh, [['w1', 'c']]);
});

test('B2: the Boss moving a doing card back to todo restarts its live worker fresh', async (t) => {
  const { fresh, send } = await floor(t, { cards: [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', ...BASE }] });
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo', notesAppend: 'boss: wrong direction, start over' } });
  assert.deepEqual(fresh, [['w1', 'c']]);
});

test('B3: no restart when the worker is busy on another doing card, or dormant', async (t) => {
  const busy = await floor(t, { cards: [
    { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', ...BASE },
    { id: 'other', title: 'Other', assignee: 'w1', status: 'doing', ...BASE }
  ] });
  busy.send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo', notesAppend: 'boss: redo' } });
  assert.deepEqual(busy.fresh, []);
  const dormant = await floor(t, { live: [] });
  dormant.send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo', notesAppend: 'boss: redo' } });
  assert.deepEqual(dormant.fresh, []);
});

test('B4: the worker moving its own card to todo is not a send-back', async (t) => {
  const { fresh, send } = await floor(t, { cards: [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', ...BASE }] });
  send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c', status: 'todo', notesAppend: 'releasing' } });
  assert.deepEqual(fresh, []);
});

// --- C. A rework message (failed Snivy gate, Boss rework) ---

test('C1: a reviewer FAIL carrying rework restarts the live worker fresh and seeds the card', async (t) => {
  const { hive, fresh, send, card } = await floor(t);
  send('snivy-1', { ...FAIL, rework: 'c' });
  assert.deepEqual(fresh, [['w1', 'c', false]]);
  const c = card('c');
  assert.equal(c.sendBacks, 1);
  assert.equal(c.sendBackHistory.length, 1);
  assert.match(c.sendBackHistory[0].answer, /far tusk roots at snout tip/);
  assert.ok(c.sendBackHistory[0].when);
  assert.match(String(c.notes), /BLOCKED: waiting Snivy/, 'earlier notes kept');
  assert.match(String(c.notes), /rework.*snivy-1.*far tusk roots/i);
  assert.match(String(c.notes), /move them under the jaw/, 'the fix list is on the card');
  assert.equal(c.status, 'todo');
  assert.equal(hive.inbox('w1').length, 0, 'nothing is mailed into the session');
});

test('C2: a rework on a doing card restarts too (the worker ended its turn waiting on the gate)', async (t) => {
  const { fresh, send, card } = await floor(t, { cards: [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', ...BASE }] });
  send('snivy-1', { ...FAIL, rework: 'c' });
  assert.deepEqual(fresh, [['w1', 'c', false]]);
  assert.equal(card('c').sendBacks, 1);
});

test('C3: an escalated Boss rework restarts fresh and re-picks from the tier walk', async (t) => {
  const { fresh, send, card } = await floor(t);
  send('god-1', { to: 'w1', act: 'request', subject: 'Rework c: tusks read as horns', body: 'Rethink the design.', rework: 'c', escalate: { reason: 'Wrong approach' } });
  assert.deepEqual(fresh, [['w1', 'c', true]]);
  assert.equal(card('c').sendBacks, 1);
});

test('C4: a dormant worker gets no hook call, but the send-back is recorded on the card and nothing is mailed', async (t) => {
  const { hive, fresh, send, card } = await floor(t, { live: [] });
  send('snivy-1', { ...FAIL, rework: 'c' });
  assert.deepEqual(fresh, []);
  assert.equal(card('c').sendBacks, 1);
  assert.equal(card('c').status, 'todo', 'its next wake starts from the card');
  assert.equal(hive.inbox('w1').length, 0);
});

test('C5: a worker busy on another doing card is not restarted', async (t) => {
  const { fresh, send, card } = await floor(t, { cards: [
    { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', ...BASE },
    { id: 'other', title: 'Other', assignee: 'w1', status: 'doing', ...BASE }
  ] });
  send('snivy-1', { ...FAIL, rework: 'c' });
  assert.deepEqual(fresh, []);
  assert.equal(card('c').sendBacks, 1);
});

test('C6: rework naming a card that is not the recipient\'s changes nothing and is refused undelivered', async (t) => {
  const { hive, fresh, send, card } = await floor(t, { cards: [
    { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', ...BASE },
    { id: 'theirs', title: 'Theirs', assignee: 'god-1', status: 'blocked', ...BASE }
  ] });
  send('snivy-1', { ...FAIL, rework: 'theirs' });
  send('snivy-1', { ...FAIL, rework: 'no-such-card' });
  assert.deepEqual(fresh, []);
  assert.equal(card('theirs').sendBacks, undefined);
  assert.equal(card('c').sendBacks, undefined);
  assert.equal(hive.inbox('w1').length, 0);
});

test('C7: a verdict without rework (a PASS, or plain mail) keeps the session', async (t) => {
  const { fresh, send, card } = await floor(t);
  send('snivy-1', { to: 'w1', act: 'inform', subject: 'ShellCharger battle-size tusks: PASS', body: 'ok' });
  assert.deepEqual(fresh, []);
  assert.equal(card('c').sendBacks, undefined);
});

// --- The senders learn the field ---

// --- E. Rework of a doing card while its worker is live mid-turn (card low2jy) ---

test('E1: a rework of a doing card under a live mid-turn worker seeds the card, calls the hook once and mails nothing', async (t) => {
  const { hive, fresh, send, card } = await floor(t, { cards: [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', ...BASE }] });
  send('snivy-1', { ...FAIL, rework: 'c' });
  assert.deepEqual(fresh, [['w1', 'c', false]]);
  const c = card('c');
  assert.equal(c.status, 'todo', 'the card leaves doing so the live session ends with it');
  assert.equal(c.sendBacks, 1);
  assert.match(String(c.notes), /move them under the jaw/, 'the fix list rides the card');
  const inbox = path.join(hive.root(), 'agents', 'w1', 'inbox');
  const mail = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((n) => n.endsWith('.json')) : [];
  assert.deepEqual(mail, [], 'nothing is typed or mailed into the live session');
});

test('E2: the mid-turn worker finishing its turn after the rework (its own todo patch) does not restart it a second time', async (t) => {
  const { fresh, send } = await floor(t, { cards: [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', ...BASE }] });
  send('snivy-1', { ...FAIL, rework: 'c' });
  send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c', notesAppend: 'late note from the old turn' } });
  assert.equal(fresh.length, 1);
});

test('E3: a second rework landing while the first restart is pending still reaches the hook, which owns the one-restart-wins claim', async (t) => {
  const { fresh, send, card } = await floor(t, { cards: [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', ...BASE }] });
  send('snivy-1', { ...FAIL, rework: 'c' });
  send('god-1', { ...FAIL, to: 'w1', subject: 'again', rework: 'c' });
  assert.equal(card('c').sendBacks, 2);
  assert.ok(fresh.length >= 1 && fresh.every((x) => x[0] === 'w1' && x[1] === 'c'));
});

test('D1: the worker and Boss protocols tell a sender to mark a send-back with "rework"', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-prompt-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  const promptOf = (args) => args.find((a) => typeof a === 'string' && a.includes('HIVE PROTOCOL')) ?? '';
  for (const meta of [{ id: 'w1', name: 'Worker', provider: 'claude', cwd: home }, { id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true }]) {
    const p = promptOf((await hive.ensureAgent(meta)).args);
    assert.ok(p, `${meta.id} has a protocol prompt`);
    assert.match(p, /"rework":"<card-id>"/, `${meta.id} prompt names the rework field`);
  }
});
