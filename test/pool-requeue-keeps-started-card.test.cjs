'use strict';

/**
 * Card camp-pool-requeue-strips-started-card:
 * A pool re-queue never takes a card from the worker whose live session was started on it.
 *
 * 12-11 07:43 CST (task-20261211013324-logz4l): Camp spawned Grookey fresh on logz4l (its start prompt named the
 * card and its pool launch was recorded). 1.4 s later the pool sweep re-queued it ("re-queued to pool:
 * grookey-muh33iy6 not free", source todo-unavailable), because Grookey still held other open pool cards. The
 * running session could not set doing or finish_card ("belongs to , not you"). Card loohdu lost its assignee
 * the same way (12-11 08:10 CST).
 *
 * Contract:
 *   - "Started" means the assignee is live and its current session was started on this card (sessionCardOf).
 *   - The sweep (reclaimUnavailablePoolCards) and a Boss todo patch (startOrRequeueTodoCard) keep such a card on
 *     its worker, claim included.
 *   - Controls: an ordinary todo pool card of the same busy worker is still re-queued, and so is the started card
 *     once the session that started it is no longer live.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-11T13:43:01Z';
const PROJECT = 'PokeCamp';
const STARTED = 'c-started';
const QUEUED = 'c-queued';

function poolCard(id, extra = {}) {
  return {
    id, title: 'Card ' + id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW, project: PROJECT,
    kind: 'code', assignment: 'pool', assignee: 'w1', claimId: 'claim-' + id, claimedAt: NOW, claimStartedAt: NOW,
    ...extra
  };
}

/** w1's other open card: while w1 is live it makes w1 not free, as Grookey's other cards did. */
const otherDoing = () => poolCard('other', { status: 'doing', claimId: undefined, claimedAt: undefined, claimStartedAt: undefined });

async function setupFloor(t, status = 'todo') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-started-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  const state = { live: ['w1'] };
  hive.setLiveAgentSource(() => state.live);
  hive.setPoolWorkerUnavailableSource(() => false);
  hive.setFreshStartHook(() => {});
  hive.writeTasks([poolCard(STARTED, { status }), poolCard(QUEUED, { status }), otherDoing()]);
  // What startPrompt records when Camp spawns w1 on the card.
  hive.sessionCardIds.set('w1', STARTED);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const send = (agent, msg) => {
    const outDir = path.join(home, 'hive', 'agents', agent, 'outbox');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { hive, state, card, send };
}

async function poolRequeues(hive) {
  await hive.flushWrites();
  const file = path.join(hive.root(), 'log.jsonl');
  const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return log.filter((e) => e.kind === 'pool-requeue').map((e) => e.id);
}

function assertKept(c, label, { claim = true } = {}) {
  assert.equal(c.assignee, 'w1', label + ': must stay on w1, got ' + JSON.stringify(c.assignee));
  if (claim) assert.equal(c.claimId, 'claim-' + c.id, label + ': its claim must be kept');
  assert.ok(!/re-queued to pool/.test(c.notes ?? ''), label + ': no re-queue note');
}

function assertRequeued(c, label) {
  assert.equal(c.assignee, '', label + ': must go back to the pool');
  assert.equal(c.status, 'todo', label);
}

test('1: the pool sweep keeps a card on the live worker whose session was started on it', async (t) => {
  const { hive, card } = await setupFloor(t);
  hive.reclaimUnavailablePoolCards();
  const requeued = await poolRequeues(hive);
  assertKept(card(STARTED), 'started card');
  assert.ok(!requeued.includes(STARTED), 'no pool-requeue logged for the started card');
  assertRequeued(card(QUEUED), 'control: the busy worker\'s other todo card');
});

test('2: a Boss todo patch keeps a card on the live worker whose session was started on it', async (t) => {
  const { hive, card, send } = await setupFloor(t, 'doing');
  await send('god-1', { to: 'harness', act: 'task-patch', body: { id: STARTED, status: 'todo', notesAppend: 'Boss: retry' } });
  await send('god-1', { to: 'harness', act: 'task-patch', body: { id: QUEUED, status: 'todo', notesAppend: 'Boss: retry' } });
  const requeued = await poolRequeues(hive);
  // doing -> todo is a hand-off, so card 3390's settleHandoff releases the claim in that write; the owner stays.
  assertKept(card(STARTED), 'started card', { claim: false });
  assert.ok(!requeued.includes(STARTED), 'no pool-requeue logged for the started card');
  assertRequeued(card(QUEUED), 'control: the busy worker\'s other todo card');
});

test('3: once the session that started the card is gone, an unavailable worker\'s card is re-queued as before', async (t) => {
  const { hive, state, card } = await setupFloor(t);
  state.live = [];
  hive.setPoolWorkerUnavailableSource((id) => id === 'w1');
  hive.reclaimUnavailablePoolCards();
  assertRequeued(card(STARTED), 'control: no live session holds it');
});
