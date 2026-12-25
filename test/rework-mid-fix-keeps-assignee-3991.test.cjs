'use strict';

/**
 * Card task-20261211015534-3991: the Boss sent a rework on a pool card while its worker was mid-fix on it (card
 * doing, no done sent). The rework re-queued the card to the pool and emptied the assignee; the worker's session
 * finished the fix anyway and its done was refused ("belongs to , not you").
 *
 * Contract: a send-back of a pool card whose worker is live and still mid-work on that very card (status doing, no
 * done awaiting review) keeps the assignee and restarts that worker fresh on it; the pool pass leaves it there and
 * the worker's done is accepted. A send-back after the done (review requested) still returns the card to the pool
 * (card 2409, test/sendback-returns-to-pool-2409). The pool pass also leaves a todo pool card on an owner the
 * harness is restarting on it (the 3437 requeue landed 3.5 s after the rework, during a restart).
 */

const { handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-11T01:50:00Z';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };
const FIX = 'fix the guard in foo.ts';

function poolCard(id, extra = {}) {
  return {
    id, title: 'Card ' + id, status: 'doing', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp',
    kind: 'research', assignment: 'pool', assignee: 'w1', claimId: 'claim-' + id, claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW,
    tokens: TOKENS, brief: 'original brief', ...extra
  };
}

async function floor(t, { card: cardExtra = {}, live = ['w1', 'w2'], unavailable = () => false, restarting = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-midfix-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => live);
  hive.setPoolWorkerUnavailableSource(unavailable);
  if (restarting) hive.setPoolOwnerRestartSource(restarting);
  const starts = [];
  hive.setFreshStartHook((agent, cardId) => { starts.push(agent + ':' + cardId); });
  hive.writeTasks([poolCard('c', cardExtra)]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  let n = 0;
  const send = async (agent, msg) => {
    const outDir = path.join(home, 'hive', 'agents', agent, 'outbox');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'm' + n++ + '.json'), JSON.stringify(msg), 'utf8');
    const r = hive.routeOnce();
    await hive.flushWrites();
    return r;
  };
  const rework = () => send('god-1', { to: 'w1', act: 'request', subject: 'send-back 1', body: FIX, rework: 'c', escalate: false });
  const logRows = async (kind) => {
    await hive.flushWrites();
    return logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !kind || r.kind === kind);
  };
  // The restart the send-back asked for: the worker's next spawn reads the card (card 795).
  const freshSession = async () => {
    fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }]));
    await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  };
  return { hive, card, send, rework, logRows, starts, freshSession };
}

test('a Boss send-back while the worker is mid-fix on the pool card keeps the assignee and restarts it fresh', async (t) => {
  const f = await floor(t);
  await f.rework();
  const c = f.card();
  assert.equal(c.assignee, 'w1', 'the worker mid-fix keeps the card, got ' + JSON.stringify(c.assignee));
  assert.equal(c.assignment, 'pool', 'still a pool card');
  assert.equal(c.status, 'todo', 'the send-back leaves doing so a fresh session starts from it');
  assert.match(String(c.brief), /fix the guard/, 'the fix list is in the brief');
  assert.deepEqual(await f.logRows('pool-requeue'), [], 'no pool requeue');
  assert.ok(f.starts.includes('w1:c'), 'w1 restarts fresh on c: ' + JSON.stringify(f.starts));
});

test('the pool pass leaves the kept send-back on its worker', async (t) => {
  const f = await floor(t);
  await f.rework();
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), [], 'nothing re-queued');
  assert.equal(f.card().assignee, 'w1');
});

test('the worker\'s done after a kept send-back is accepted, not refused as someone else\'s card', async (t) => {
  const f = await floor(t);
  await f.rework();
  f.hive.reclaimUnavailablePoolCards();
  await f.freshSession();
  f.hive.patchTask('c', { status: 'doing' });
  await f.send('w1', { to: 'god-1', act: 'done', subject: 'c done', body: 'fixed.', cardId: 'c' });
  const refused = (await f.logRows()).filter((r) => /refused/.test(String(r.kind)) && r.from === 'w1');
  assert.deepEqual(refused, [], 'w1\'s done is not refused');
  assert.ok(handledDones(f.hive).some((m) => m.act === 'done' && m.cardId === 'c'), 'the Boss gets w1\'s done');
});

test('a send-back after the done (review requested) still returns the pool card to the pool (card 2409)', async (t) => {
  const f = await floor(t, { card: { review: { requestedAt: NOW }, notes: 'r1 done' } });
  await f.rework();
  assert.ok(!f.card().assignee, 'back in the pool, assignee ' + JSON.stringify(f.card().assignee));
});

test('a send-back to a worker whose session is not live returns the pool card to the pool', async (t) => {
  const f = await floor(t, { live: ['w2'] });
  await f.rework();
  assert.ok(!f.card().assignee, 'back in the pool, assignee ' + JSON.stringify(f.card().assignee));
});

test('the pool pass leaves a todo pool card on an owner the harness is restarting on it', async (t) => {
  const f = await floor(t, { card: { status: 'todo' }, unavailable: (id) => id === 'w1', restarting: (id) => id === 'w1' });
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), [], 'nothing re-queued while w1 restarts');
  assert.equal(f.card().assignee, 'w1');
});

test('the pool pass still re-queues a todo pool card of an unavailable owner that is not restarting', async (t) => {
  const f = await floor(t, { card: { status: 'todo' }, unavailable: (id) => id === 'w1', restarting: () => false });
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c']);
  assert.ok(!f.card().assignee);
});
