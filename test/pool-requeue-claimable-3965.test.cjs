'use strict';

/**
 * Card task-20261210144338-3965: a re-queued pool card must be claimable.
 * A stale reviewPassed made poolWorkError say "need manual assignment", so a card re-queued
 * after a send-back sat unassigned and unclaimed. Re-queue now clears reviewPassed (the
 * send-back invalidates it) and keeps approveAction.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');

const NOW = '2026-12-10T14:00:00Z';
const PROJECT = 'PokeCamp';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };

function poolCard(id, extra = {}) {
  return {
    id,
    title: 'Card ' + id,
    status: 'doing',
    dependsOn: [],
    priority: 'high',
    createdAt: NOW,
    project: PROJECT,
    kind: 'code',
    assignment: 'pool',
    assignee: 'w1',
    claimId: 'claim-' + id,
    claimedAt: NOW,
    claimStartedAt: NOW,
    startedAt: NOW,
    ...extra
  };
}

/** w1's other card: while w1 is live this makes it busy, so it is not free for any of the cards above. */
function otherDoing(assignee = 'w1') {
  return poolCard('other', { title: 'Other active card', assignee, priority: 'medium', tokens: TOKENS, merge: false, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined });
}

async function setupFloor(t, { live = ['w1'], unavailable = [], tasks = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-requeue-2428-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  const state = { live: [...live], unavailable: new Set(unavailable) };
  hive.setLiveAgentSource(() => state.live);
  hive.setPoolWorkerUnavailableSource((id) => state.unavailable.has(id));
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId, repick) => { fresh.push({ agentId, cardId, repick }); });
  hive.writeTasks(tasks);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const send = (agent, msg) => {
    const outDir = path.join(home, 'hive', 'agents', agent, 'outbox');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { home, hive, state, fresh, card, send };
}


function otherDoing() {
  return poolCard('other', { title: 'Other active card', priority: 'medium', tokens: TOKENS, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined });
}

async function setupFloor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-requeue-3965-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => ['w1']);
  hive.setPoolWorkerUnavailableSource(() => false);
  hive.writeTasks(tasks);
  return { hive, card: (id) => hive.tasks().tasks.find((x) => x.id === id) };
}

const APPROVE = { type: 'merge', repo: '/nonexistent', worktree: '/nonexistent/wt', branch: 'w1/c', target: 'lime/local', head: 'abc', q: 'Merge?', askedAt: NOW };

test('requeuePoolCard clears a stale reviewPassed so the pool can claim the card', async (t) => {
  const { hive, card } = await setupFloor(t, [poolCard('c1', { status: 'todo', reviewPassed: { head: 'abc' } })]);
  assert.equal(hive.requeuePoolCard('c1', 're-queued to pool: w1 not free'), true);
  const c = card('c1');
  assert.equal(c.assignee || '', '');
  assert.equal(c.reviewPassed, undefined);
  assert.ok(queuedPoolCard(c), 'card is claimable');
});

test('requeuePoolCard keeps approveAction', async (t) => {
  const { hive, card } = await setupFloor(t, [poolCard('c1', { status: 'todo', approveAction: APPROVE })]);
  hive.requeuePoolCard('c1', 'x');
  assert.deepEqual(card('c1').approveAction, APPROVE);
});

test('pool pass: a busy worker\'s todo reviewPassed card ends claimable, not unassigned and stuck', async (t) => {
  const { hive, card } = await setupFloor(t, [
    otherDoing(),
    poolCard('c1', { status: 'todo', claimId: undefined, reviewPassed: { head: 'abc' } })
  ]);
  hive.reclaimUnavailablePoolCards();
  const c = card('c1');
  if (!c.assignee) assert.ok(queuedPoolCard(c), 'unassigned card must be claimable');
  assert.equal(c.reviewPassed, undefined);
});

test('requeuePoolCard refuses a card the pool can never claim, so it stays with its worker', async (t) => {
  // A suite decline re-queued kind:coverage cards; the pool never claims a non-generic kind, so they sat unowned in todo.
  const { hive, card } = await setupFloor(t, [poolCard('c1', { kind: 'coverage' })]);
  assert.equal(hive.requeuePoolCard('c1', 'Camp gate declined w1/c'), false);
  const c = card('c1');
  assert.equal(c.assignee, 'w1');
  assert.equal(c.status, 'doing');
});
