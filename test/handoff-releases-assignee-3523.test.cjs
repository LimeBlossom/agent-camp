'use strict';

/**
 * Card task-20261210050404-3523: a hand-off (done awaiting review, testsReady then:handoff, merge ask, merge suite,
 * close not merged, park) releases the assignee with the claim in the same write, and every send-back leaves an
 * unassigned pool card the pool may give to any free worker (preferredAssignee a hint only). Design:
 * docs/design/3523-handoff-releases-assignee.md. Each test drives the real writer and reads the stored card back.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { openCards } = loadTs('src/shared/openCards.ts');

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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-handoff-3523-'));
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
const log = (f) => logText(f.hive).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3523-git-'));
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

async function baseSettled(f) {
  for (let i = 0; i < 100 && f.get('c').baseCheck; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(f.get('c').baseCheck, undefined, 'base check settled');
}

const W3 = { id: 'w3', dormant: false, live: true, idle: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'] };
/** The pool's plan for c alone with a free worker w3 (and any more workers given). */
const claimOf = (f, workers = [W3]) => {
  const p = planPoolClaim(f.hive.tasks().tasks.filter((x) => x.id === 'c'), { workers });
  return p ? { cardId: p.cardId, assignee: p.assignee } : null;
};

/** Released: no assignee, no claim, a pool card; the control card untouched. */
function assertReleased(f) {
  const c = f.get('c');
  assert.ok(!c.assignee, 'assignee released: ' + JSON.stringify(c.assignee));
  assert.equal(c.assignment, 'pool');
  assert.equal(c.claimId, undefined, 'claim released');
  assert.notEqual(c.status, 'doing');
  assert.equal(f.get('other').assignee, 'w2', 'control card keeps its assignee');
  assert.equal(f.get('other').status, 'doing');
  return c;
}

function storeRaw(f, tasks) {
  fs.writeFileSync(path.join(f.hive.root(), 'tasks.json'), JSON.stringify({ tasks }), 'utf8');
}

// ---- hand-off writers release the assignee ----------------------------------------------------------------------

test('H1: a worker done clears the assignee in the write that leaves doing; handedOff.by keeps the author', async (t) => {
  const f = await floor(t);
  workerDone(f);
  const c = assertReleased(f);
  assert.equal(c.handedOff?.by, 'w1');
  assert.deepEqual(kinds(f, c), ['review']);
});

test("H2: a testsReady hand-off drops the author's open-card count by one and the pool claims the card for a different worker once the Boss wait ends", async (t) => {
  const g = gitBranch(t);
  const f = await floor(t, card('c', { ...CLAIM, assignee: 'w2', status: 'todo' }));
  await f.hive.ensureAgent({ id: 'tw', name: 'Tester', provider: 'claude', cwd: f.home, role: 'Unit test writer' });
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id === 'c' ? { ...x, assignee: 'tw', status: 'doing' } : x)));
  const before = openCards('tw', f.hive.tasks().tasks).length;
  const out = f.hive.applyTaskMessage('tw', 'task-patch', { id: 'c', testsReady: { branch: g.branch, worktree: g.dir, head: g.head, uncovered: [] } });
  const c = assertReleased(f);
  assert.equal(c.testsReady?.then, 'handoff', JSON.stringify(out));
  assert.equal(c.handedOff?.by, 'tw');
  assert.equal(openCards('tw', f.hive.tasks().tasks).length, before - 1, 'author holds one card fewer');
  await baseSettled(f);
  assert.ok(f.get('c').review, 'red on base: the Boss reviews the tests');
  assert.equal(claimOf(f), null, 'not claimable while the Boss reviews the tests');
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'todo', notesAppend: 'tests approved, implement' });
  assert.deepEqual(claimOf(f), { cardId: 'c', assignee: 'w3' }, 'a different worker can take it');
});

test('H3: the merge ask, markVerifying and holdForBoss each clear the assignee in the write that leaves doing', async (t) => {
  const writers = {
    ask: (f) => askMerge(f),
    verifying: (f) => f.hive.markVerifying('/hive/agents/w1/outbox/done.json', 'c', 'w1/c'),
    hold: (f) => f.hive.holdForBoss('w1', 'god-1', { branch: 'w1/c', cardId: 'c' }, 'not merged', 'merge refused')
  };
  for (const [name, run] of Object.entries(writers)) {
    const f = await floor(t);
    run(f);
    const c = f.get('c');
    assert.ok(!c.assignee, name + ': assignee released');
    assert.equal(c.claimId, undefined, name + ': claim released');
    assert.equal(c.handedOff?.by, 'w1', name + ': author kept');
  }
});

test('H4: a worker park clears the assignee; the pool skips the parked card, and the lifted park gives it back to the parker', async (t) => {
  const f = await floor(t);
  const out = f.hive.applyTaskMessage('w1', 'task-patch', { id: 'c', waitingOn: { kind: 'restart', why: 'the new jail build' } });
  const c = assertReleased(f);
  assert.ok(c.workerWait, 'parked: ' + JSON.stringify(out));
  assert.equal(claimOf(f), null, 'a parked card is not claimed');
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', waitingOn: null, notesAppend: 'park lifted' });
  assert.equal(f.get('c').assignee, 'w1');
  assert.equal(claimOf(f), null, 'not the pool\'s to give out');
});

test('P1: the pool never claims an unassigned card that waits on the Boss (review, verifying, merge ask)', () => {
  const base = card('c', { assignment: 'pool', assignee: '', status: 'todo' });
  assert.deepEqual(planPoolClaim([base], { workers: [W3] })?.cardId, 'c', 'control: a plain pool card is claimed');
  for (const wait of [{ review: { requestedAt: T0 } }, { verifying: { branch: 'w1/c', since: T0 } }, { approveAction: APP }]) {
    assert.equal(planPoolClaim([{ ...base, ...wait }], { workers: [W3] }), null, JSON.stringify(wait));
  }
});

// ---- send-backs: back to the pool, author a hint ---------------------------------------------------------------

test('S1: applyRework to the author of a handed-off card is accepted; the card goes back to the pool unassigned with the author as a hint', async (t) => {
  const f = await floor(t);
  workerDone(f);
  const other = f.hive.applyRework('god-1', { id: 'rw2', from: 'god-1', to: 'w2', act: 'request', subject: 'Rework c', body: 'fix it', rework: 'c', escalate: false, timestamp: T0 });
  assert.equal(other.ok, false, 'a recipient who never had the card is refused');
  const r = f.hive.applyRework('god-1', { id: 'rw', from: 'god-1', to: 'w1', act: 'request', subject: 'Rework c', body: 'fix it', rework: 'c', escalate: false, timestamp: T0 });
  assert.ok(r.ok, JSON.stringify(r));
  const c = assertReleased(f);
  assert.equal(c.status, 'todo');
  assert.equal(c.review, undefined, 'Boss wait ended');
  assert.equal(c.sendBacks, 1);
  assert.equal(c.preferredAssignee, 'w1', 'author is a hint');
  // After the send-back the card is an unowned pool card; a Boss rework of it re-queues (card 790), so no further refusal here.
});

test('S2: cardMove on a handed-off card with no assignee sends it back to the pool unassigned', async (t) => {
  const f = await floor(t);
  askMerge(f);
  assert.ok(!f.get('c').assignee, 'hand-off released the assignee');
  assert.ok(f.hive.cardMove('c', 'send back: fix it'), 'cardMove accepts the handed-off card');
  const c = assertReleased(f);
  assert.equal(c.status, 'todo');
  assert.equal(c.approveAction, undefined);
  assert.equal(c.handedOff, undefined);
  assert.equal(c.preferredAssignee, 'w1');
});

test('S3: a Boss task-patch todo on a handed-off card ends the wait and leaves it a claimable pool card', async (t) => {
  const f = await floor(t);
  workerDone(f);
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'todo', notesAppend: 'send back: wrong approach' });
  const c = assertReleased(f);
  assert.equal(c.review, undefined);
  assert.equal(c.handedOff, undefined);
  assert.deepEqual(claimOf(f), { cardId: 'c', assignee: 'w3' });
});

// ---- attribution, held dones, migration ------------------------------------------------------------------------

test('A1: handedOff.by keeps the author through later writes and a run still binds the hand-off to its author', async (t) => {
  const f = await floor(t);
  const start = new Date(Date.now() - 60_000).toISOString();
  workerDone(f);
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', notesAppend: 'looking at it' });
  const c = f.get('c');
  assert.ok(!c.assignee);
  assert.equal(c.handedOff?.by, 'w1', 'a later write does not null the author');
  f.hive.recordCardModelRun({ agentId: 'w1', models: ['claude-opus-5-5'], start, end: new Date(Date.now() + 1000).toISOString() });
  assert.ok(JSON.stringify(f.get('c').models || []).includes('claude-opus-5-5'), 'run bound: ' + JSON.stringify(f.get('c').models));
});

test('D1: a done held during the base check replays for its author after the hand-off cleared the assignee', async (t) => {
  const g = gitBranch(t);
  const f = await floor(t, card('c', { ...CLAIM, assignee: 'w2', status: 'todo' }));
  await f.hive.ensureAgent({ id: 'tw', name: 'Tester', provider: 'claude', cwd: f.home, role: 'Unit test writer' });
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id === 'c' ? { ...x, assignee: 'tw', status: 'doing' } : x)));
  f.hive.applyTaskMessage('tw', 'task-patch', { id: 'c', testsReady: { branch: g.branch, worktree: g.dir, head: g.head, uncovered: [] } });
  const c = f.get('c');
  assert.ok(!c.assignee, 'hand-off released the assignee');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3523-held-'));
  t.after(() => rmTree(dir));
  const full = path.join(dir, 'done.json');
  const archived = path.join(dir, 'done.json.held');
  fs.writeFileSync(archived, JSON.stringify({ from: 'tw', to: 'god-1', act: 'done', subject: 'c done', body: 'tests', cardId: 'c' }));
  f.hive.replayHeldDones([{ from: 'tw', full, archived }], 'c', c, g.head);
  assert.ok(fs.existsSync(full) && !fs.existsSync(archived), 'held done replayed, not dropped as reassigned');
});

test('M1: migrateHandedOffDoingCards clears the assignee of stored handed-off and parked cards, keeps by, notes it; idempotent', async (t) => {
  const f = await floor(t);
  const prior = '2026-12-08T09:00:00.000Z';
  storeRaw(f, [
    card('c', { assignment: 'pool', status: 'todo', updatedAt: prior, review: { requestedAt: prior }, handedOff: { at: prior, by: 'w1' } }),
    card('p', { assignment: 'pool', status: 'todo', updatedAt: prior, workerWait: { kind: 'restart', why: 'jail build', since: prior } }),
    card('other', { assignee: 'w2', assignment: 'pool', claimId: 'claim-o', claimedAt: T0, claimStartedAt: T0 })
  ]);
  assert.deepEqual(f.hive.migrateHandedOffDoingCards().sort(), ['c', 'p']);
  const c = assertReleased(f);
  assert.deepEqual(c.handedOff, { at: prior, by: 'w1' });
  assert.match(String(c.notes), /3523: hand-off released w1/);
  assert.ok(!f.get('p').assignee, 'parked card released');
  assert.equal(f.get('p').assignment, 'pool');
  assert.deepEqual(f.hive.migrateHandedOffDoingCards(), []);
});

// ---- review send-back 1: the migration's poolable check, and a hint is never an author ----------------------------

test('M2: migrateHandedOffDoingCards keeps the assignee of handed-off cards the pool could never claim', async (t) => {
  const prior = '2026-12-08T10:00:00.000Z';
  const waiting = { status: 'todo', updatedAt: prior, review: { requestedAt: prior }, handedOff: { at: prior, by: 'w1' } };
  const f = await floor(t, card('c', CLAIM), [
    card('np', { ...waiting, project: undefined }),
    card('net', { ...waiting, netAllow: 'example.com' })
  ]);
  f.hive.migrateHandedOffDoingCards();
  for (const id of ['np', 'net']) {
    assert.equal(f.get(id).assignee, 'w1', id + ' keeps its worker: the pool could never claim it');
    assert.ok(!/3523: hand-off released/.test(String(f.get(id).notes || '')), id + ' has no release note');
  }
});

test('M3: migrateHandedOffDoingCards moves a stored parked doing card to todo when it releases the worker, and drops its claim', async (t) => {
  const f = await floor(t);
  const prior = '2026-12-08T09:00:00.000Z';
  storeRaw(f, [card('p', { ...CLAIM, updatedAt: prior, workerWait: { kind: 'restart', why: 'jail build', since: prior } })]);
  assert.deepEqual(f.hive.migrateHandedOffDoingCards(), ['p']);
  const p = f.get('p');
  assert.equal(p.status, 'todo', 'a released parked card leaves doing');
  assert.ok(!p.assignee, 'released');
  assert.equal(p.releasedBy, 'w1');
  for (const k of ['claimId', 'claimedAt', 'claimStartedAt']) assert.equal(p[k], undefined, k + ' released');
  assert.deepEqual(f.hive.migrateHandedOffDoingCards(), [], 'idempotent');
});

test('H5: settleHandoff rule e moves a parked doing card to todo in the write that releases its worker', () => {
  const { settleHandoff } = loadTs('src/shared/settleHandoff.ts');
  const before = card('p', CLAIM);
  const parked = { ...before, workerWait: { kind: 'restart', why: 'jail build', since: T0 } };
  const { card: out, flipped, released } = settleHandoff(before, parked, T0);
  assert.equal(out.status, 'todo');
  assert.ok(!out.assignee);
  assert.equal(out.releasedBy, 'w1');
  assert.equal(out.claimId, undefined);
  assert.ok(flipped && released);
});

test('C1: a Boss close of a never-worked pool card whose preferredAssignee is only a hint stamps no author and runs no close merge', async (t) => {
  const f = await floor(t, card('c', { assignee: '', assignment: 'pool', status: 'todo', preferredAssignee: 'w1', startedAt: undefined }));
  const merges = [];
  f.hive.autoFfMergeOnDone = (who) => { merges.push(who); return null; };
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'done', result: 'Not needed' });
  assert.deepEqual(merges, [], 'no close merge for a hint');
  const c = f.get('c');
  assert.equal(c.status, 'done');
  assert.ok(!c.assignee, 'the hint is not stamped as assignee: ' + JSON.stringify(c.assignee));
});

test('C2: a Boss close of a released card whose wait ended merges for the worker the hand-off released it from', async (t) => {
  const f = await floor(t);
  workerDone(f);
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'todo', notesAppend: 'send back' });
  assert.equal(f.get('c').releasedBy, 'w1');
  const merges = [];
  f.hive.autoFfMergeOnDone = (who) => { merges.push(who); return null; };
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'done', result: 'Landed by hand' });
  assert.deepEqual(merges, ['w1']);
  assert.equal(f.get('c').assignee, 'w1', 'done card attributed to its author');
});
