'use strict';

/**
 * Card task-20261208144249-2409, round 3 (Lime 12-08 22:17 CST): "review findings can go to any worker since the
 * details are in the card, not the agent."
 *
 * Contract: a send-back (rework) of a pool card clears its assignee and returns it to the pool as todo every time,
 * busy worker or free, with the fix list in the card brief; the next free eligible worker claims it from the brief
 * and branch. Its done is routed (to the reviewer when one is seated). A done from the previous worker after the
 * re-queue is refused with a reason that says the card went back to the pool. A directly assigned card (no
 * assignment "pool") keeps its assignee. This reverses camp-sendback-keeps-assignee for pool cards.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-08T18:16:53Z';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };
const FIX = 'fix the guard in foo.ts';

function poolCard(id, extra = {}) {
  return {
    id, title: 'Card ' + id, status: 'doing', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp',
    kind: 'research', assignment: 'pool', assignee: 'w1', claimId: 'claim-' + id, claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW,
    tokens: TOKENS, brief: 'original brief', ...extra
  };
}

function poolWorker(id, extra = {}) {
  return { id, dormant: true, restorable: true, role: 'Developer', kinds: ['code', 'research'], projects: ['PokeCamp'], ...extra };
}

async function floor(t, { busy = true, reviewer = false, card: cardExtra = { review: { requestedAt: NOW }, notes: 'r1 done' } } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sendback-pool-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'rev', name: 'Reviewer', provider: 'claude', cwd: home, role: reviewer ? 'Code Reviewer' : 'Developer' });
  hive.setLiveAgentSource(() => ['w1', 'w2']);
  hive.setPoolWorkerUnavailableSource(() => false);
  const starts = [];
  hive.setFreshStartHook((agent, cardId) => { starts.push(agent + ':' + cardId); });
  const other = poolCard('other', { priority: 'medium', merge: false, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined });
  hive.writeTasks([poolCard('c', cardExtra), ...(busy ? [other] : [])]);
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
  const rework = (sender) => send(sender, { to: 'w1', act: 'request', subject: 'send-back 1', body: FIX, rework: 'c', escalate: false });
  const logRows = async (kind) => {
    await hive.flushWrites();
    const file = path.join(hive.root(), 'log.jsonl');
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !kind || r.kind === kind);
  };
  const claim = (who) => {
    const state = { workers: [poolWorker(who)] };
    const planned = planPoolClaim(hive.tasks().tasks, state);
    assert.equal(planned && planned.cardId, 'c', 'the pool offers c, got ' + JSON.stringify(planned && planned.cardId));
    assert.equal(hive.claimPoolTask(planned.card, who, state), true, who + ' claims c');
    hive.patchTask('c', { status: 'doing', claimStartedAt: new Date().toISOString() });
  };
  return { hive, card, send, rework, logRows, starts, claim };
}

function assertPooled(c, label) {
  assert.ok(!c.assignee, label + ': the card must be back in the pool, assignee ' + JSON.stringify(c.assignee));
  assert.equal(c.status, 'todo', label + ': status');
  assert.equal(c.assignment, 'pool', label + ': still a pool card');
  assert.ok(!c.claimId, label + ': claim cleared');
  assert.match(String(c.brief), /original brief/, label + ': the earlier brief is kept');
  assert.match(String(c.brief), /fix the guard in foo\.ts/, label + ': the fix list is in the brief, got ' + JSON.stringify(c.brief));
}

for (const sender of ['rev', 'god-1']) {
  test('a send-back from ' + sender + ' while the worker is busy returns the pool card to the pool with the fixes in its brief', async (t) => {
    const f = await floor(t);
    await f.rework(sender);
    assertPooled(f.card(), 'after the send-back');
    assert.equal(f.card().sendBacks, 1);
    const rows = await f.logRows('rework');
    assert.ok(rows.some((r) => r.id === 'c' && r.requeued === true), 'rework row says requeued: ' + JSON.stringify(rows));
  });
}

test('a send-back returns a pool card to the pool even when its worker is free: no preference for the previous worker', async (t) => {
  const f = await floor(t, { busy: false });
  await f.rework('rev');
  assertPooled(f.card(), 'after the send-back');
  assert.ok(!f.starts.includes('w1:c'), 'w1 is not restarted on c, starts ' + JSON.stringify(f.starts));
});

test('Camp\'s merge-review send-back returns a pool card to the pool with the findings in its brief', async (t) => {
  const f = await floor(t, { busy: false });
  const out = f.hive.applyRework('harness', { id: 'merge-review', from: 'harness', to: 'w1', act: 'request', subject: 'Rework c: blocking merge review findings', body: 'abc1234#1: ' + FIX, rework: 'c', escalate: false, timestamp: new Date().toISOString() });
  assert.equal(out.ok, true, JSON.stringify(out));
  assertPooled(f.card(), 'after the merge-review send-back');
  assert.match(String(f.card().brief), /Review send-back 1/);
});

test('another idle worker claims the sent-back card and its done is routed to the reviewer', async (t) => {
  const f = await floor(t, { busy: false, reviewer: true });
  await f.rework('god-1');
  assertPooled(f.card(), 'after the send-back');
  f.claim('w2');
  assert.equal(f.card().assignee, 'w2');
  await f.send('w2', { to: 'god-1', act: 'done', subject: 'c done', body: 'fixed.', cardId: 'c' });
  const refused = (await f.logRows()).filter((r) => /^done-refused/.test(String(r.kind)));
  assert.deepEqual(refused, [], 'w2\'s done is not refused');
  const review = f.hive.tasks().tasks.find((x) => x && x.reviewOf && x.reviewOf.card === 'c');
  assert.ok(review || f.card().review, 'the done opened a review for the reviewer: ' + JSON.stringify(f.card()));
  assert.ok(!f.hive.inbox('god-1').some((m) => m.act === 'done' && m.cardId === 'c'), 'the Boss does not get the done');
});

for (const busy of [true, false]) {
  test('the previous worker\'s done after the re-queue is refused with a clear reason (' + (busy ? 'w1 busy on another card' : 'w1 has no other card') + ')', async (t) => {
    const f = await floor(t, { busy });
    await f.rework('rev');
    f.claim('w2');
    await f.send('w1', { to: 'god-1', act: 'done', subject: 'c done', body: 'fixed.', cardId: 'c' });
    const rows = (await f.logRows()).filter((r) => r.kind === 'done-refused-requeued');
    assert.equal(rows.length, 1, 'one done-refused-requeued row: ' + JSON.stringify((await f.logRows()).slice(-5)));
    assert.match(String(rows[0].reason), /back to the pool/);
    assert.ok(!f.hive.inbox('god-1').some((m) => m.act === 'done' && m.cardId === 'c'), 'the Boss does not get w1\'s done');
    const told = f.hive.inbox('w1').filter((m) => /Done refused/.test(String(m.subject)));
    assert.equal(told.length, 1, 'w1 is told why');
    assert.match(String(told[0].body), /back to the pool/);
    assert.equal(f.card().assignee, 'w2', 'w2 keeps the card');
  });
}

test('a send-back clears a stale approve action and passed review so the pool can hand the card out (card 2400)', async (t) => {
  const approve = { type: 'merge', repo: '/r', worktree: '/w', branch: 'w1/c', target: 'lime/local', head: 'abc1234', q: 'Merge?', askedAt: NOW };
  const f = await floor(t, { busy: false, card: { review: { requestedAt: NOW }, approveAction: approve, reviewPassed: { head: 'abc1234', at: NOW } } });
  await f.rework('god-1');
  assertPooled(f.card(), 'after the send-back');
  assert.ok(!f.card().approveAction, 'approve action cleared: ' + JSON.stringify(f.card().approveAction));
  assert.ok(!f.card().reviewPassed, 'passed review cleared');
  f.claim('w2');
  assert.equal(f.card().assignee, 'w2');
});

// Card 3523: the hand-off released the assignee of a directly assigned card too, so its send-back goes to the pool.
test('a directly assigned card sent back goes to the pool with its author preferred (3523)', async (t) => {
  const f = await floor(t, { busy: false, card: { assignment: undefined, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, review: { requestedAt: NOW } } });
  await f.rework('rev');
  assertPooled(f.card(), 'after the send-back');
  assert.equal(f.card().preferredAssignee, 'w1');
});

test('the pool pass re-queues a todo pool card of a busy worker, send-backs or not', async (t) => {
  const f = await floor(t, { card: { status: 'todo', sendBacks: 1 } });
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c']);
});

test('the author\'s done on a card it reclaimed after a send-back and then handed off is not refused as re-queued', async (t) => {
  const f = await floor(t, { busy: false });
  // w1 lost c to a send-back, claimed it again, finished it, and its hand-off released the assignee (3523).
  f.hive.writeTasks([poolCard('c', { status: 'todo', assignee: '', claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, requeuedFrom: 'w1', review: { requestedAt: NOW }, handedOff: { at: NOW, by: 'w1' } })]);
  assert.equal(f.card().handedOff && f.card().handedOff.by, 'w1', 'setup: c is handed off by w1: ' + JSON.stringify(f.card()));
  await f.send('w1', { to: 'god-1', act: 'done', subject: 'c done', body: 'fixed.', cardId: 'c' });
  const rows = (await f.logRows()).filter((r) => r.kind === 'done-refused-requeued');
  assert.deepEqual(rows, [], 'the author\'s done is not refused as re-queued');
});
