'use strict';

// Work queued for a head that was then sent back is dropped: a waiting done never costs a suite run, and a review
// result, landed finding, held ask or approved run for that head is not routed onward.
// Rows: task-20261221221759-656 (12-21, sent back twice at 58abf66), task-20261216133947-796 (12-20, re-queued done
// ran 10.3 min) and deflake-review-passed-held-done-2182-mxw2nun6 (12-20, landed replay ran again for 18.5 min).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { memoryHive } = require('../test-support/memory-hive.cjs');
const loadTs = require('../test-support/load-ts.cjs');

const { dropSentBackWork, sendBackMark } = loadTs('src/main/sentBackWork.ts');

const HEAD = '58abf66' + 'a'.repeat(33);
const NEWER = '151f508' + 'c'.repeat(33);
const BASE = 'b'.repeat(40);
const fakeGit = (cwd, args) => {
  if (args[0] === 'rev-parse') return { status: 0, stdout: (String(args[args.length - 1]).includes('lime/local') ? BASE : HEAD) + '\n', stderr: '' };
  if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return { status: args[2] === BASE ? 0 : 1, stdout: '', stderr: '' };
  if (args[0] === 'merge-base') return { status: 0, stdout: BASE + '\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
};
const flush = () => new Promise((r) => setImmediate(r));
async function pass(hive, pred) { for (let i = 0; i < 100 && !pred(); i++) { hive.routeOnce(); await flush(); } }

async function floor(t, card = {}, repo = undefined) {
  const m = memoryHive({ git: fakeGit });
  const hive = m.hive;
  hive.gitRead = fakeGit;
  hive.setFfMergeDeps({ repos: { Camp: repo ?? m.home, GT: m.home }, git: fakeGit });
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: m.home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: m.home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: m.home });
  const ready = { branch: 'w1/c', worktree: m.home, head: HEAD, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-21T23:00:00.000Z' };
  const base = { id: 'c', title: 'Card c', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-21T22:00:00.000Z', testsReady: ready };
  hive.writeTasks([{ ...base, ...card }]);
  const card_ = () => hive.readLedger().find((c) => c.id === 'c');
  // Kept as they are appended: a memory hive's logTail loses a row once it leaves the unwritten queue.
  const appended = [];
  const append = hive.appendLog;
  hive.appendLog = function (row) { appended.push(row); return append.apply(this, arguments); };
  const rows = (kind) => appended.filter((r) => r.kind === kind);
  const sendBack = (by = 'reviewer', extra = {}) => hive.applyRework(by, hive.normalize({ to: 'w1', act: 'request', subject: 'Rework c', body: 'fix it', rework: 'c', escalate: false, ...extra }, by));
  /** A suite queue whose first job stays running until release(), with the card's job waiting behind it. */
  const runs = [];
  let release;
  let begin;
  const started = new Promise((r) => { begin = r; });
  const held = new Promise((r) => { release = r; });
  hive.campSuiteRunner = async () => { begin(); if (runs.push('run') === 1) await held; return { ok: true, line: 'green' }; };
  const plan = (branch) => ({ repo: '/camp', target: 'lime/local', branch, worktree: '.', base: BASE, candidate: HEAD });
  t.after(() => release());
  const queueWaiting = (file, msg) => {
    const full = m.agentDir('w1') + '/outbox/' + file;
    m.send('w1', file, msg);
    hive.queueCampSuite(plan('w9/first'), () => true, () => {});
    hive.campSuiteOutbox.set(full, null);
    hive.queueCampSuite(plan('w1/c'), () => m.exists(full), () => {}, undefined, { agentId: 'w1', full, cardId: 'c' });
    return full;
  };
  const finish = async () => { release(); await hive.campSuiteQueue; };
  return { m, hive, card: card_, rows, sendBack, queueWaiting, finish, runs, started, ready };
}

const DONE = { to: 'god', act: 'done', subject: 'c done', body: 'ready for merge.', cardId: 'c' };

async function assertDroppedBeforeItsRun(f, full, refusalKind) {
  await pass(f.hive, () => !f.m.exists(full));
  assert.equal(f.rows(refusalKind).length, 1, 'refused while the job waits: ' + JSON.stringify(f.hive.logTail(8)));
  assert.equal(f.rows('suite-job-dropped').length, 1, JSON.stringify(f.hive.logTail(8)));
  assert.equal(f.rows('suite-job-dropped')[0].reason, refusalKind);
  assert.equal(f.hive.campSuiteOutbox.has(full), false);
  await f.finish();
  assert.equal(f.runs.length, 1, 'only the job already running ran a suite');
  assert.equal(f.hive.campSuitePending, 0);
}

test('796: a waiting done for a card re-queued to the pool is refused before its suite run', async (t) => {
  const f = await floor(t, { assignment: 'pool' });
  const full = f.queueWaiting('done.json', DONE);
  assert.equal(f.sendBack('god').requeued, true);
  await assertDroppedBeforeItsRun(f, full, 'done-refused-requeued');
});

test('2182: a replayed done for a card that already landed is archived before its suite run', async (t) => {
  const f = await floor(t, { review: { requestedAt: '2026-12-20T19:00:00.000Z' } });
  const replay = { ...DONE, subject: 'c reviewed' };
  const full = f.queueWaiting('review-accepted-c.json', replay);
  f.hive.replayFileHashes.set(full, crypto.createHash('sha256').update(f.m.read(full)).digest('hex'));
  f.hive.writeTasks(f.hive.readLedger().map((c) => ({ ...c, status: 'done' })));
  await assertDroppedBeforeItsRun(f, full, 'review-replay-moot');
});

test('656: a waiting done at a sent-back head is refused before its suite run', async (t) => {
  const f = await floor(t);
  const full = f.queueWaiting('done.json', DONE);
  assert.equal(f.sendBack().ok, true);
  await assertDroppedBeforeItsRun(f, full, 'done-refused-sent-back');
});

/** A card the router would merge: its repo is on disk, its tokens are typed and its head is accepted past the tests. */
const MERGEABLE = {
  branch: 'w1/c',
  testsReady: { branch: 'w1/c', worktree: '.', head: NEWER, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-21T23:00:00.000Z' },
  tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no change' },
  reviewPassed: { head: HEAD, by: 'reviewer', at: '2026-12-21T23:30:00.000Z' }
};

test('a waiting done stays queued while nothing makes it dead', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sent-back-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const f = await floor(t, MERGEABLE, repo);
  const full = f.queueWaiting('done.json', DONE);
  // The first run starts only once every done waiting behind it has been checked for a hold.
  await f.started;
  await pass(f.hive, () => false);
  assert.equal(f.m.exists(full), true);
  assert.equal(f.rows('suite-job-dropped').length, 0);
  assert.deepEqual(f.rows('suite-held-ahead'), []);
  assert.deepEqual(f.rows('suite-hold-check-failed'), [], 'the ahead check ran and let it stay');
});

const REVIEW = { id: 'rv', title: 'Review c', assignee: 'reviewer', status: 'doing', project: 'WWR', dependsOn: [], createdAt: '2026-12-21T23:35:00.000Z', reviewOf: { card: 'c', head: HEAD, branch: 'w1/c', round: 1, findings: [] } };

/** 656's card had no typed branch: the send-back's head is only on the open review. */
async function branchless(t, extra = {}) {
  const f = await floor(t, { project: 'WWR', testsReady: undefined, ...extra });
  f.hive.writeTasks([...f.hive.readLedger(), REVIEW]);
  assert.equal(f.sendBack().ok, true);
  return f;
}

test('656: a send-back of a card with no typed branch records the head under review', async (t) => {
  const f = await branchless(t);
  assert.equal(f.card().sentBackHead?.head, HEAD);
});

const SEND_BACK = { verdict: 'send_back', fixes: [], leftovers: [], coverage: [], escalate: false };
const ACCEPT = { ...SEND_BACK, verdict: 'accept' };
const sentBack = async (t, card) => { const f = await floor(t, card); assert.equal(f.sendBack().ok, true); return f; };

test('no review opens for a sent-back head, and one log row says so', async (t) => {
  const f = await sentBack(t);
  const cards = f.hive.readLedger().length;
  const info = { head: HEAD, repo: f.m.home, branch: 'w1/c', worktree: f.m.home, target: 'lime/local' };
  assert.equal(f.hive.openReviewCard('c', info), undefined);
  assert.equal(f.hive.openReviewCard('c', info), undefined);
  assert.equal(f.hive.readLedger().length, cards);
  assert.deepEqual(f.rows('sent-back-work-dropped').map((r) => [r.id, r.what, r.head]), [['c', 'review-open', HEAD]]);
  assert.equal(f.hive.routeReviewWait('c', { cause: 'done-auto-block', head: HEAD }), 'kept', 'and Lime is not asked instead');
});

test('a newer head is still reviewed', async (t) => {
  const f = await sentBack(t);
  assert.ok(f.hive.openReviewCard('c', { head: NEWER, repo: f.m.home, branch: 'w1/c', worktree: f.m.home, target: 'lime/local' }));
  assert.equal(f.rows('sent-back-work-dropped').length, 0);
});

test('a review verdict for a sent-back head neither sends back again nor accepts', async (t) => {
  const f = await sentBack(t);
  const rc = { id: 'rv', reviewOf: REVIEW.reviewOf };
  f.hive.reviewSendBack(f.card(), SEND_BACK, 'reviewer', HEAD);
  f.hive.reviewAccept(f.card(), rc, ACCEPT, 'reviewer');
  assert.equal(f.card().sendBacks, 1);
  assert.equal(f.card().reviewSendBacks, undefined);
  assert.equal(f.card().reviewPassed, undefined);
  assert.deepEqual(f.rows('sent-back-work-dropped').map((r) => r.what), ['review-send-back', 'review-accept']);
});

test('a review opened before a send-back that could name no head is dropped', async (t) => {
  const f = await floor(t, { project: 'WWR', testsReady: undefined });
  const rc = { id: 'rv', reviewOf: { card: 'c', round: 1, findings: [], sentBackMark: '0:' } };
  assert.equal(f.sendBack('god').ok, true);
  f.hive.reviewAccept(f.card(), rc, ACCEPT, 'reviewer');
  assert.equal(f.card().reviewPassed, undefined);
  assert.equal(f.rows('sent-back-work-dropped').length, 1);
});

test('landed findings on a sent-back head are noted, not sent back twice', async (t) => {
  const f = await sentBack(t, { merges: [{ sha: HEAD, repo: '/camp', target: 'lime/local' }] });
  assert.equal(f.hive.sendBackForLandedFindings(f.card(), [{ id: 'F1', text: 'broken' }]), false);
  assert.equal(f.card().sendBacks, 1);
  assert.match(JSON.stringify(f.card().notes), /F1: broken/);
});

const ASK = { entry: { q: 'Merge c?', askedAt: '2026-12-21T23:00:00.000Z' }, action: { type: 'merge', repo: '/camp', worktree: '/nope', branch: 'w1/c', target: 'lime/local', head: HEAD }, since: '2026-12-21T23:00:00.000Z' };

test('a merge ask held for a sent-back head does not reach Lime', async (t) => {
  const f = await sentBack(t);
  // The send-back itself drops a held ask (held-ask-approved-1002); this is the guard for one still on the card.
  f.hive.patchTask('c', { heldAsk: ASK });
  f.hive.setMergeReviewer({ reviewStatus: () => ({ state: 'clean' }) });
  await f.hive.driveHeldAsk('c');
  assert.equal(f.card().humanQA, undefined);
  assert.deepEqual(f.rows('sent-back-work-dropped').map((r) => r.what), ['held-ask']);
});

const NO_CHANGE = { noCodeChange: true };

test('noCodeChange: the same head is reviewed again, and its accept clears the send-back', async (t) => {
  const f = await floor(t);
  assert.equal(f.sendBack('god', NO_CHANGE).ok, true);
  const mark = sendBackMark(f.card());
  f.hive.openReviewCard('c', { head: HEAD, repo: f.m.home, branch: 'w1/c', worktree: f.m.home, target: 'lime/local', done: { from: 'w1', subject: DONE.subject, body: DONE.body } });
  const rc = f.hive.readLedger().find((c) => c.reviewOf?.card === 'c');
  assert.equal(rc?.reviewOf.head, HEAD, JSON.stringify(f.hive.logTail(8)));
  f.hive.reviewAccept(f.card(), rc, ACCEPT, 'reviewer');
  assert.equal(f.card().reviewPassed?.head, HEAD, JSON.stringify(f.hive.logTail(8)));
  assert.equal(f.card().sentBackHead ?? undefined, undefined, 'left on, it would refuse the replayed done');
  assert.equal(f.rows('sent-back-work-dropped').length, 0);
  assert.equal(dropSentBackWork(f.hive, 'held-ask', { cardId: 'c', head: HEAD, mark }), false, 'the accept is no new send-back');
});

test('noCodeChange: an ancestor is not reviewed, and a merge ask from before the send-back still drops', async (t) => {
  const f = await floor(t);
  assert.equal(f.sendBack('god', NO_CHANGE).ok, true);
  // The send-back drops a held ask itself, so this one stands for a copy still on the card.
  f.hive.patchTask('c', { heldAsk: ASK });
  assert.equal(f.hive.openReviewCard('c', { head: BASE, repo: f.m.home, branch: 'w1/c', worktree: f.m.home, target: 'lime/local' }), undefined);
  f.hive.setMergeReviewer({ reviewStatus: () => ({ state: 'clean' }) });
  await f.hive.driveHeldAsk('c');
  assert.equal(f.card().humanQA, undefined);
  assert.deepEqual(f.rows('sent-back-work-dropped').map((r) => r.what), ['review-open', 'held-ask']);
});

test('noCodeChange: a done already waiting when the card was sent back is refused before its suite run', async (t) => {
  const f = await floor(t);
  const full = f.queueWaiting('done.json', DONE);
  assert.equal(f.sendBack('god', NO_CHANGE).ok, true);
  assert.equal(f.card().sentBackHead?.noCodeChange, true);
  await assertDroppedBeforeItsRun(f, full, 'done-refused-sent-back');
});

test('noCodeChange: a verdict from a review opened before the send-back still drops, so an earlier accept merges nothing', async (t) => {
  const f = await floor(t);
  f.hive.openReviewCard('c', { head: HEAD, repo: f.m.home, branch: 'w1/c', worktree: f.m.home, target: 'lime/local', done: { from: 'w1', subject: DONE.subject, body: DONE.body } });
  const rc = f.hive.readLedger().find((c) => c.reviewOf?.card === 'c');
  assert.equal(f.sendBack('god', NO_CHANGE).ok, true);
  f.hive.reviewAccept(f.card(), rc, ACCEPT, 'reviewer');
  assert.equal(f.card().reviewPassed, undefined, JSON.stringify(f.hive.logTail(8)));
  assert.equal(f.card().sentBackHead?.noCodeChange, true);
  assert.deepEqual(f.rows('sent-back-work-dropped').map((r) => r.what), ['review-accept']);
});

test('noCodeChange: a reviewer send_back carries it, and its own head is not refused as already sent back', async (t) => {
  const history = { reviewHistory: [{ verdict: 'send_back', head: HEAD, repo: '/camp', branch: 'w1/c', at: '2026-12-21T23:40:00.000Z' }] };
  const fixes = [{ where: 'card brief', scenario: 'no evidence', expected: 'paste the output' }];
  const f = await floor(t, history);
  f.hive.reviewSendBack(f.card(), { ...SEND_BACK, fixes, noCodeChange: true }, 'reviewer', HEAD);
  assert.equal(f.card().sentBackHead?.head, HEAD, JSON.stringify(f.hive.logTail(8)));
  assert.equal(f.card().sentBackHead?.noCodeChange, true);
  assert.equal(f.hive.refuseDoneAtSentBackHead(f.card()), false);

  const plain = await floor(t, history);
  plain.hive.reviewSendBack(plain.card(), { ...SEND_BACK, fixes }, 'reviewer', HEAD);
  assert.equal(plain.card().sentBackHead?.noCodeChange, undefined);
  assert.equal(plain.hive.refuseDoneAtSentBackHead(plain.card()), true);
});

test('an approved test run that finishes after a send-back does not send back again', async (t) => {
  const f = await floor(t);
  let finish;
  const action = { ...ASK.action, q: 'Merge c?' };
  f.hive.holdApprovedRun(f.card(), action, 'good', new Promise((r) => { finish = r; }));
  const settled = f.hive.approvedRuns.get('/camp').settled;
  assert.equal(f.sendBack().ok, true);
  finish({ kind: 'review-blocked', head: HEAD, blocking: ['broken'] });
  await settled;
  assert.equal(f.card().sendBacks, 1);
  assert.deepEqual(f.rows('sent-back-work-dropped').map((r) => r.what), ['approved-run']);
});
