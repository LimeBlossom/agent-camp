'use strict';

/**
 * Card task-20261210024315-3390 (writers only, send-back 15): every hand-off path leaves raw status doing and releases
 * the pool claim in the same write; every send-back ends the Boss wait, merge ask included, and dismisses the ask's open
 * question. Each test drives the real writer (applyTaskMessage, markVerifying, holdForBoss, cardMove, applyRework,
 * the startup migrations, recordCardModelRun) and reads the stored card back. Readers are card 3390-readers; views
 * are card 3390-views.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');

const T0 = '2026-12-09T10:00:00.000Z';
const SHA = '9bf95ba76db6f1f795e164778cffb0a443ff0f46';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };
const CLAIM = { assignment: 'pool', claimId: 'claim-c', claimedAt: T0, claimStartedAt: T0 };
const MERGE_Q = 'Merge w1/c into main?';
const ASK = { type: 'merge', repo: '/x', worktree: '/x', branch: 'w1/c', target: 'main', head: SHA };
const APP = { ...ASK, q: MERGE_Q, askedAt: T0 };

function card(id, extra = {}) {
  return { id, title: 'Card ' + id, status: 'doing', dependsOn: [], priority: 'high', createdAt: T0, updatedAt: T0, project: 'PokeCamp', kind: 'code', assignee: 'w1', startedAt: T0, tokens: TOKENS, brief: 'Fix on w1/c; tests green.', ...extra };
}

/** A floor whose card c is a claimed pool card w1 works now (doing), beside a control card w2 works. */
async function floor(t, c = card('c', CLAIM), more = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-handoff-3390-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => ['w1', 'w2']);
  hive.setAgentIdleSource(() => true);
  const started = [];
  hive.setFreshStartHook((agentId, cardId) => started.push(agentId + ':' + cardId));
  hive.writeTasks([c, card('other', { assignee: 'w2', assignment: 'pool', claimId: 'claim-o', claimedAt: T0, claimStartedAt: T0 }), ...more]);
  const get = (id) => hive.tasks().tasks.find((x) => x.id === id);
  return { home, hive, get, started };
}

const kinds = (f, c) => computeWaitingOn(c, f.hive.tasks().tasks).map((w) => w.kind);
const log = (f) => (f.hive.appends.flushSync(), fs.readFileSync)(path.join(f.hive.root(), 'log.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

/** The hand-off contract: out of doing, no claim, the control card untouched. */
function assertLeftDoing(f, status = 'todo') {
  const c = f.get('c');
  assert.equal(c.status, status, 'left doing');
  assert.equal(c.claimId, undefined, 'claimId released');
  assert.equal(c.claimedAt, undefined, 'claimedAt released');
  assert.equal(c.claimStartedAt, undefined, 'claimStartedAt released');
  const other = f.get('other');
  assert.equal(other.status, 'doing', 'control card stays doing');
  assert.equal(other.claimId, 'claim-o', 'control card keeps its claim');
  return c;
}

function gitBranch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3390-git-'));
  t.after(() => rmTree(dir));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env }).trim();
  git('init', '-q', '-b', 'red');
  fs.writeFileSync(path.join(dir, 'x.test.cjs'), 'red');
  git('add', '.');
  git('commit', '-q', '-m', 'red');
  return { dir, branch: 'red', head: git('rev-parse', 'HEAD') };
}

/** The Boss puts the merge ask on c through the real task-patch path (approveAction plus its question). */
function askMerge(f) {
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', approveAction: ASK, humanQAAppend: { q: MERGE_Q } });
  const c = f.get('c');
  assert.ok(c.approveAction, 'merge ask stored: ' + JSON.stringify(out));
  return c;
}

/** The worker's done message to the Boss, parked by the harness's real done writer (autoBlockOnDone). */
function workerDone(f, from = 'w1') {
  f.hive.autoBlockOnDone(from, { id: 'done-' + from, from, to: 'god-1', act: 'done', subject: 'c done', body: 'Implemented c on w1/c.', cardId: 'c', timestamp: new Date().toISOString() });
}

const openAsk = (c) => (c.humanQA || []).find((e) => e.q === MERGE_Q);

// ---- hand-off writers: each leaves doing and releases the claim in the same write ----------------------------------

test('W1: a worker done message (autoBlockOnDone park) leaves doing, releases the claim, waits on a routed review', async (t) => {
  const f = await floor(t);
  workerDone(f);
  const c = assertLeftDoing(f);
  assert.equal(c.handedOff.by, 'w1');
  assert.deepEqual(kinds(f, c), ['review']);
});

test('W2: a tests-only writer testsReady checkpoint (then:handoff) leaves doing, releases the claim, waits on its head', async (t) => {
  const g = gitBranch(t);
  const f = await floor(t, card('c', { ...CLAIM, assignee: 'w2', status: 'todo' }));
  await f.hive.ensureAgent({ id: 'tw', name: 'Tester', provider: 'claude', cwd: f.home, role: 'Unit test writer' });
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id === 'c' ? { ...x, assignee: 'tw', status: 'doing' } : x)));
  const out = f.hive.applyTaskMessage('tw', 'task-patch', { id: 'c', testsReady: { branch: g.branch, worktree: g.dir, head: g.head, uncovered: [] } });
  const c = assertLeftDoing(f);
  assert.equal(c.testsReady?.then, 'handoff', JSON.stringify(out));
  assert.equal(c.review.head, g.head);
  assert.equal(c.handedOff.by, 'tw');
});

test('W3: the Boss merge ask (approveAction + question) leaves doing, releases the claim, keeps the question open', async (t) => {
  const f = await floor(t);
  askMerge(f);
  const c = assertLeftDoing(f);
  assert.ok(c.handedOff);
  assert.ok(openAsk(c), 'question asked');
  assert.equal(openAsk(c).dismissedAt, undefined, 'a hand-off dismisses nothing');
});

test('W4: markVerifying (the merge gate suite starting) leaves doing, releases the claim, waits verifying', async (t) => {
  const f = await floor(t);
  f.hive.markVerifying('/hive/agents/w1/outbox/done.json', 'c', 'w1/c');
  const c = assertLeftDoing(f);
  assert.equal(c.verifying.branch, 'w1/c');
  assert.deepEqual(kinds(f, c), ['verifying']);
});

test('W5: holdForBoss (a close that did not merge) leaves doing, releases the claim, waits on the Boss', async (t) => {
  const f = await floor(t);
  f.hive.holdForBoss('w1', 'god-1', { branch: 'w1/c', cardId: 'c' }, 'not merged', 'merge refused');
  const c = assertLeftDoing(f);
  assert.ok(c.review, 'Boss review set');
  assert.ok(c.handedOff);
});

test('W6: a worker park (waitingOn restart) leaves doing and releases the claim; a park is not a Boss hand-off', async (t) => {
  const f = await floor(t);
  const out = f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', waitingOn: { kind: 'restart', why: 'the new jail build' } });
  const c = assertLeftDoing(f);
  assert.ok(c.workerWait, 'parked: ' + JSON.stringify(out));
  assert.equal(c.handedOff, undefined);
});

test('W7: a worker patch to doing on a handed-off card stays todo, wait kept, no claim; the released card refuses it (3523)', async (t) => {
  const f = await floor(t);
  workerDone(f);
  f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', status: 'doing' });
  const c = assertLeftDoing(f);
  assert.ok(c.review);
  const rows = log(f).filter((r) => r.kind === 'handed-off-leaves-doing' && r.taskId === 'c');
  // Card 3523: the hand-off released the assignee, so the worker's doing patch is refused and only the hand-off flip is logged.
  assert.equal(rows.filter((r) => r.waits).length, 1, 'the hand-off flip is logged with its waits');
});

test('W8: a small batch keeps its shared claim when one member is handed off', async (t) => {
  const f = await floor(t, card('c', CLAIM), [card('b2', { ...CLAIM, status: 'todo' })]);
  workerDone(f);
  const c = f.get('c');
  assert.equal(c.status, 'todo');
  assert.equal(c.claimId, 'claim-c', 'shared batch claim kept for smallBatchOf');
  assert.equal(f.get('b2').claimId, 'claim-c');
});

// ---- send-backs: end every Boss wait in the same write, merge ask included ----------------------------------------

test('S1: a Boss patch status doing on a merge-ask hand-off ends the ask, dismisses its question, sends it to the pool (3523)', async (t) => {
  const f = await floor(t);
  askMerge(f);
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'doing', notesAppend: 'rework: fix it' });
  const c = f.get('c');
  // Card 3523: the hand-off released the assignee; the Boss's doing patch is a send-back to the pool, its author preferred.
  assert.equal(c.status, 'todo');
  assert.ok(!c.assignee, 'no assignee: ' + JSON.stringify(c.assignee));
  assert.equal(c.preferredAssignee, 'w1');
  assert.equal(c.approveAction, undefined);
  assert.equal(c.handedOff, undefined);
  assert.equal(c.claimId, undefined, 'claim stays released');
  assert.ok(openAsk(c).dismissedAt, 'open question dismissed');
});

test('S2: a Boss patch status todo on a claimed doing card leaves doing and releases the claim in that write', async (t) => {
  const f = await floor(t);
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'todo', notesAppend: 'send back: wrong approach' });
  const c = assertLeftDoing(f);
  assert.equal(c.handedOff, undefined);
});

test('S3: cardMove on a merge-ask hand-off ends the ask, dismisses its question and sends it to the pool (3523)', async (t) => {
  const f = await floor(t);
  askMerge(f);
  assert.ok(f.hive.cardMove('c', 'send back: fix it'));
  const c = f.get('c');
  assert.equal(c.approveAction, undefined);
  assert.equal(c.handedOff, undefined);
  assert.ok(openAsk(c).dismissedAt, 'open question dismissed');
  assert.equal(c.claimId, undefined);
  // Card 3523: the released card goes to the pool with its author preferred; no worker is started on it directly.
  assert.ok(!c.assignee, 'no assignee: ' + JSON.stringify(c.assignee));
  assert.equal(c.preferredAssignee, 'w1');
  assert.deepEqual(f.started, []);
});

test('S4: cardMove on a claimed doing card leaves doing and releases the claim in that write', async (t) => {
  const f = await floor(t);
  assert.ok(f.hive.cardMove('c', 'send back: fix it'));
  const c = f.get('c');
  assert.notEqual(c.status, 'doing');
  assert.equal(c.claimId, undefined);
  assert.equal(c.claimStartedAt, undefined);
});

test('S5: a cardMove rebase request (new approveAction, pendingRebase) keeps the merge question open', async (t) => {
  const f = await floor(t);
  askMerge(f);
  assert.ok(f.hive.cardMove('c', 'rebase w1/c onto main', { approveAction: { ...APP, pendingRebase: { round: 1, since: T0 } } }));
  const c = f.get('c');
  assert.ok(c.approveAction?.pendingRebase, 'rebase ask kept');
  assert.equal(openAsk(c).dismissedAt, undefined, 'question not dismissed');
  assert.equal(c.handedOff, undefined, 'a rebase is the worker\'s own work, not a hand-off');
});

test('S6: applyRework on a merge-ask hand-off ends the ask, dismisses its question, and the worker gets the card', async (t) => {
  const f = await floor(t);
  askMerge(f);
  const r = f.hive.applyRework('god-1', { id: 'rw', from: 'god-1', to: 'w1', act: 'request', subject: 'Rework c', body: 'fix it', rework: 'c', escalate: false, timestamp: T0 });
  assert.ok(r.ok, JSON.stringify(r));
  const c = f.get('c');
  assert.equal(c.approveAction, undefined);
  assert.equal(c.handedOff, undefined);
  assert.ok(openAsk(c).dismissedAt, 'open question dismissed');
  assert.equal(c.claimId, undefined);
  assert.deepEqual(kinds(f, c).filter((k) => k === 'boss-review' || k === 'verifying' || k === 'review'), [], 'no Boss wait left');
});

test('S7: applyRework on a claimed doing card leaves doing and releases the claim in that write', async (t) => {
  const f = await floor(t);
  const r = f.hive.applyRework('god-1', { id: 'rw', from: 'god-1', to: 'w1', act: 'request', subject: 'Rework c', body: 'fix it', rework: 'c', escalate: false, timestamp: T0 });
  assert.ok(r.ok, JSON.stringify(r));
  const c = f.get('c');
  assert.equal(c.claimId, undefined);
  assert.equal(c.claimStartedAt, undefined);
  assert.equal(c.sendBacks, 1);
});

// ---- one-time migration and the orphaned gate sweep ---------------------------------------------------------------

/** Writes a ledger as an older build stored it: straight to disk, no funnel. */
function storeRaw(f, tasks) {
  fs.writeFileSync(path.join(f.hive.root(), 'tasks.json'), JSON.stringify({ tasks }), 'utf8');
}

test('M1: migrateHandedOffDoingCards moves stored doing+review to todo, at = prior updatedAt, claim released; idempotent', async (t) => {
  const f = await floor(t);
  const prior = '2026-12-08T09:00:00.000Z';
  storeRaw(f, [
    card('c', { ...CLAIM, updatedAt: prior, review: { requestedAt: prior } }),
    card('t', { status: 'todo', updatedAt: prior, approveAction: APP }),
    card('other', { assignee: 'w2', assignment: 'pool', claimId: 'claim-o', claimedAt: T0, claimStartedAt: T0 })
  ]);
  assert.deepEqual(f.hive.migrateHandedOffDoingCards().sort(), ['c', 't']);
  const c = assertLeftDoing(f);
  assert.deepEqual(c.handedOff, { at: prior, by: 'w1' });
  assert.match(String(c.notes), /3390: handed off, waits on review/);
  assert.deepEqual(f.get('t').handedOff, { at: prior, by: 'w1' });
  assert.equal(f.get('t').status, 'todo');
  assert.deepEqual(f.hive.migrateHandedOffDoingCards(), []);
});

test('M2: startup order, migration then the verifying sweep: doing+verifying ends todo in Boss review, at kept', async (t) => {
  const f = await floor(t);
  const prior = '2026-12-08T09:00:00.000Z';
  storeRaw(f, [card('c', { ...CLAIM, updatedAt: prior, verifying: { branch: 'w1/c', since: prior } }), card('other', { assignee: 'w2', assignment: 'pool', claimId: 'claim-o', claimedAt: T0, claimStartedAt: T0 })]);
  assert.deepEqual(f.hive.migrateHandedOffDoingCards(), ['c']);
  assert.deepEqual(f.hive.sweepOrphanedVerifying(), ['c']);
  const c = assertLeftDoing(f);
  assert.equal(c.verifying, undefined);
  assert.equal(c.review.requestedAt, prior);
  assert.deepEqual(c.handedOff, { at: prior, by: 'w1' });
  assert.deepEqual(f.hive.sweepOrphanedVerifying(), []);
  // Card 858: the lost gate is no bare Boss review; the startup sweep routes it in the same boot.
  assert.equal(c.review.cause, 'gate-lost');
  assert.equal(f.hive.rerouteBareReviews().routed.some((r) => r.id === 'c'), true);
});

// ---- the model-run binding a hand-off would otherwise lose --------------------------------------------------------

test('R1: a run with no doing card binds the card its agent handed off inside the run', async (t) => {
  const f = await floor(t);
  const start = new Date(Date.now() - 60_000).toISOString();
  workerDone(f);
  f.hive.recordCardModelRun({ agentId: 'w1', models: ['claude-opus-5-5'], start, end: new Date(Date.now() + 1000).toISOString() });
  const c = f.get('c');
  assert.equal(c.status, 'todo');
  assert.ok(JSON.stringify(c.models || []).includes('claude-opus-5-5'), 'run bound: ' + JSON.stringify(c.models));
});
