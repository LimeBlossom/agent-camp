'use strict';

// Card 453: a review record (review.stage 'reviewer') must not outlive its review card. When the review card is
// archived, missing or done, the record either applies the stored verdict (accept, send_back at the open round and
// head) or is cleared and the review reissued for the stored done. Edge cases (done sources, deleteTask call site,
// G0 ordering, head ties on the reissue) are out of scope here: they live on card task-20261220203606-468 (453b).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');
const { until } = require('../test-support/wait.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const DONE = { from: 'bulbasaur', subject: 'c1 done', body: 'Fix on worker/c1 @ ' + HEAD };
const FIX = { where: 'src/x.ts:1', scenario: 'breaks on empty input', expected: 'returns []' };

/** A source card c1 waiting on review card rc1 (round 1, head HEAD) with the reviewer's stored report; rc1 is archived
 *  (absent from the ledger) unless rcStatus names a closed state. */
async function floor(t, { report, rcStatus, head = HEAD, noReviewer = false, status = 'doing', tip } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-review-453-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  if (!noReviewer) await hive.ensureAgent({ id: 'rvA', name: 'RevA', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  if (tip) hive.reviewMergeInfo = () => ({ head: tip });
  const base = { project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', brief: 'b' };
  const src = {
    ...base, id: 'c1', title: 'c1', status, assignee: 'bulbasaur', branch: 'worker/c1',
    review: { requestedAt: '2026-12-11T10:00:00.000Z', by: 'rvA', stage: 'reviewer', round: 1, reviewCard: 'rc1', head, done: DONE },
    ...(report ? {
      reviewReport: { card: 'c1', head, verdict: report, fixes: report === 'send_back' ? [FIX] : [], escalate: false, coverage: [], leftovers: [], by: 'rvA', round: 1, at: '2026-12-11T11:00:00.000Z' },
      reviewHistory: [{ round: 1, verdict: report, head, by: 'rvA' }]
    } : {})
  };
  const cards = [src];
  if (rcStatus) cards.push({ ...base, id: 'rc1', title: 'rc1', status: rcStatus, assignee: 'rvA', reviewOf: { card: 'c1', round: 1, head } });
  hive.writeTasks(cards);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const logs = (kind) => hive.logTail(300).filter((r) => r.kind === kind && (r.id === 'c1' || r.cleared?.includes?.('c1')));
  return { hive, home, card, logs };
}

test('T3a: an accept stored at the open round is applied when its review card closes at runtime', async (t) => {
  const f = await floor(t, { report: 'accept', rcStatus: 'doing' });
  f.hive.patchTask('rc1', { status: 'done', merge: false, result: 'closed' });
  assert.equal(f.logs('review-accept-reapplied').length, 1, 'the stored accept was applied, not dropped with the record');
});

test('T3b: the startup sweep applies a stored accept whose review card was archived', async (t) => {
  const f = await floor(t, { report: 'accept' });
  f.hive.clearDeadReviewStamps();
  assert.equal(f.logs('review-accept-reapplied').length, 1);
  f.hive.clearDeadReviewStamps();
  assert.equal(f.logs('review-accept-reapplied').length, 1, 'a second sweep does nothing');
});

test('T3b: an accept stored for another head is not applied; the record is cleared and the review reissued', async (t) => {
  const f = await floor(t, { report: 'accept' });
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === 'c1' ? { ...c, reviewReport: { ...c.reviewReport, head: OTHER_HEAD } } : c)));
  f.hive.clearDeadReviewStamps();
  assert.equal(f.logs('review-accept-reapplied').length, 0);
  assert.notEqual(f.card('c1').review?.reviewCard, 'rc1', 'the dead review card is no longer named');
});

for (const rcStatus of [undefined, 'done']) {
  test('T3d: a stored send_back is applied once when its review card is ' + (rcStatus ?? 'archived'), async (t) => {
    const f = await floor(t, { report: 'send_back', rcStatus });
    f.hive.clearDeadReviewStamps();
    const sent = () => f.card('c1').reviewSendBacks;
    assert.equal(sent(), 1, 'the send-back was applied');
    assert.equal(f.card('c1').review, undefined, 'the review wait ended with the send-back');
    f.hive.clearDeadReviewStamps();
    assert.equal(sent(), 1, 'a second sweep is a no-op');
  });
}

test('T2: the sweep clears a record whose review card was archived and reissues the review for the stored done', async (t) => {
  const f = await floor(t);
  f.hive.clearDeadReviewStamps();
  const open = f.hive.openReviewCardsOf('c1');
  assert.equal(open.length, 1, 'a new review card is open');
  assert.notEqual(open[0].id, 'rc1');
  assert.equal(open[0].reviewOf?.head, HEAD);
  const after = f.card('c1');
  assert.equal(after.review.reviewCard, open[0].id);
  assert.deepEqual(after.review.done, DONE, 'the stored done travels to the new review');
  assert.ok(f.hive.validReviewWait(after));
  f.hive.clearDeadReviewStamps();
  assert.equal(f.hive.openReviewCardsOf('c1').length, 1, 'idempotent');
});

test('T2b: with no reviewer seat, a dead review record waits for a reviewer and Lime is not asked', async (t) => {
  const f = await floor(t, { noReviewer: true });
  const to = f.hive.revalidateReviewWait('c1', 'review-card-closed');
  assert.equal(to, 'awaiting-reviewer');
  const after = f.card('c1');
  assert.equal(after.review.stage, 'no-reviewer');
  assert.ok(f.hive.validReviewWait(after));
  assert.equal(after.humanQA?.length ?? 0, 0, 'Lime is not asked');
});

// ---- 453b: stranded-review edge cases (design: docs/design/453b-stranded-review-edges.md) ----
const TIP = 'c'.repeat(40);

test('T2c merged done source settles nothing', async (t) => {
  const f = await floor(t, { status: 'done' });
  assert.equal(f.hive.settleDeadReview('c1', 'startup'), 'none');
  f.hive.clearDeadReviewStamps();
  assert.equal(f.hive.openReviewCardsOf('c1').length, 0, 'no review card opened for a merged source');
  assert.equal(f.logs('review-dead-settled').length, 0);
  assert.equal(f.card('c1').review.reviewCard, 'rc1', 'the record is left alone');
});

test('T3f parked done source settles held done', async (t) => {
  const f = await floor(t, { status: 'blocked' });
  f.hive.clearDeadReviewStamps();
  const open = f.hive.openReviewCardsOf('c1');
  assert.equal(open.length, 1, 'a review card is reissued for the parked source');
  const after = f.card('c1');
  assert.equal(after.status, 'blocked', 'the parked marker is kept');
  assert.deepEqual(after.review.done, DONE, 'the held done is not lost');
  assert.equal(after.review.reviewCard, open[0].id);
});

test('T3g parked no-seat keeps held done and waits for a reviewer', async (t) => {
  const f = await floor(t, { status: 'blocked', noReviewer: true, rcStatus: 'doing' });
  f.hive.patchTask('rc1', { status: 'done', merge: false, result: 'closed' });
  assert.equal(f.card('c1').review?.stage, undefined, 'the dead stamp is cleared');
  assert.deepEqual(f.card('c1').review?.done, DONE, 'the held done survives the close');
  const to = f.hive.revalidateReviewWait('c1', 'review-card-closed');
  assert.equal(to, 'awaiting-reviewer', 'the held done waits for a reviewer, not stranded');
  assert.equal(f.card('c1').humanQA?.length ?? 0, 0, 'Lime is not asked');
  assert.deepEqual(f.card('c1').review?.done, DONE, 'the held done is still held after routing');
});

test('T3c reissue card head done and record head', async (t) => {
  const f = await floor(t, { report: 'accept', tip: TIP });
  f.hive.clearDeadReviewStamps();
  const open = f.hive.openReviewCardsOf('c1');
  assert.equal(open.length, 1);
  assert.equal(open[0].reviewOf?.head, TIP, 'the tip head wins over the stale record head');
  const after = f.card('c1');
  assert.equal(after.review.head, TIP, 'the record head follows the new card');
  assert.equal(after.review.reviewCard, open[0].id);
  assert.deepEqual(after.review.done, DONE, 'the held done travels to the new review');
});

test('T4 deleteTask clears the parent stamp', async (t) => {
  const f = await floor(t, { rcStatus: 'doing' });
  assert.equal(f.hive.deleteTask('rc1'), true);
  const after = f.card('c1');
  assert.equal(after.review?.stage, undefined, 'the stamp is cleared');
  assert.equal(after.review?.reviewCard, undefined);
  const g = await floor(t, { rcStatus: 'doing', status: 'done' });
  g.hive.deleteTask('rc1');
  assert.equal(g.card('c1').review.reviewCard, 'rc1', 'a done parent is left alone');
  const h = await floor(t, { rcStatus: 'doing' });
  h.hive.writeTasks(h.hive.readLedger().map((c) => (c.id === 'c1' ? { ...c, review: { ...c.review, reviewCard: 'rcX' } } : c)));
  h.hive.deleteTask('rc1');
  assert.equal(h.card('c1').review.reviewCard, 'rcX', 'another card stamp is left alone');
});

test('T4b deleteTask parked held done routes to a reissued review', async (t) => {
  const f = await floor(t, { status: 'blocked', rcStatus: 'doing' });
  assert.equal(f.hive.deleteTask('rc1'), true);
  assert.deepEqual(f.card('c1').review?.done, DONE, 'the held done survives the delete');
  f.hive.clearDeadReviewStamps();
  const open = f.hive.openReviewCardsOf('c1');
  assert.equal(open.length, 1, 'the held done is reissued to the seated reviewer');
  assert.equal(open[0].reviewOf?.head, HEAD, 'the reissue is for the stored head');
  const after = f.card('c1');
  assert.equal(after.status, 'blocked', 'the parked marker is kept');
  assert.equal(after.review.reviewCard, open[0].id, 'the record names the reissued card');
  assert.deepEqual(after.review.done, DONE, 'the held done is still held for the new review');
  assert.equal(after.humanQA?.length ?? 0, 0, 'Lime is not asked while a reviewer is seated');
});

test('T4c deleteTask parked no-seat keeps held done and waits for a reviewer', async (t) => {
  const f = await floor(t, { status: 'blocked', noReviewer: true, rcStatus: 'doing' });
  assert.equal(f.hive.deleteTask('rc1'), true);
  assert.equal(f.card('c1').review?.stage, undefined, 'the dead stamp is cleared');
  assert.deepEqual(f.card('c1').review?.done, DONE, 'the held done survives the delete');
  assert.equal(f.hive.revalidateReviewWait('c1', 'review-card-closed'), 'awaiting-reviewer', 'the held done waits for a reviewer');
  assert.equal(f.card('c1').humanQA?.length ?? 0, 0, 'Lime is not asked');
  assert.deepEqual(f.card('c1').review?.done, DONE, 'the held done is still held after routing');
});

test('T4d deleteTask blocked source with no held done opens no new review', async (t) => {
  const f = await floor(t, { status: 'blocked', rcStatus: 'doing' });
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => {
    if (x.id !== 'c1') return x;
    const { done, ...review } = x.review;
    return { ...x, review };
  }));
  assert.equal(f.hive.deleteTask('rc1'), true);
  assert.equal(f.card('c1').review?.stage, undefined, 'the stamp is cleared as before');
  assert.equal(f.hive.openReviewCardsOf('c1').length, 0, 'no review was handed off, so none is opened');
});

// ---- T1: a merge-review rework leaves the record; the next done must open a fresh review ----
function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

test('T1: after a merge-review rework, a new done gets a fresh review card', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-review-453-git-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp');
  const wt = path.join(root, 'wt');
  const BRANCH = 'worker/c1';
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  const commit = (name) => { fs.writeFileSync(path.join(wt, name), name + '\n'); git(wt, 'add', name); git(wt, 'commit', '-qm', name); return git(wt, 'rev-parse', 'HEAD'); };
  const acceptedHead = commit('first.txt');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: 'worker', name: 'Worker', provider: 'claude', cwd: home });
  rmTree(path.join(home, 'hive', '.git'));
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  // The state the merge review left: accepted at round 4, review card archived, record still stage reviewer.
  hive.writeTasks([{
    id: 'c1', title: 'Camp: c1', assignee: 'worker', status: 'doing', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-07T00:00:00.000Z', branch: BRANCH,
    testsReady: { branch: BRANCH, worktree: wt, head: acceptedHead, then: 'handoff', uncovered: [], declaredAt: '2026-12-07T00:01:00.000Z' },
    review: { requestedAt: '2026-12-08T00:00:00.000Z', by: 'reviewer', stage: 'reviewer', round: 4, reviewCard: 'rvgone', head: acceptedHead },
    reviewReport: { card: 'c1', head: acceptedHead, verdict: 'accept', fixes: [], escalate: false, coverage: [], leftovers: [], by: 'reviewer', round: 4, at: '2026-12-08T01:00:00.000Z' }
  }]);
  const tip = commit('rework.txt');
  const outbox = path.join(home, 'hive', 'agents', 'worker', 'outbox', 'done.json');
  fs.writeFileSync(outbox, JSON.stringify({ to: 'god', act: 'done', subject: 'c1 done', cardId: 'c1', body: 'Fix on ' + BRANCH + ' @ ' + tip + ' (worktree ' + wt + ').\n# tests 3\n# pass 3\n# fail 0', tokens: TOKENS }));
  const opened = () => hive.logTail(300).filter((r) => r.kind === 'review-open' && r.id === 'c1');
  await until(async () => { await hive.routeSettled(); return opened().length > 0; });
  assert.equal(opened().length, 1, JSON.stringify(hive.logTail(30).map((r) => [r.kind, r.reason ?? r.subject ?? ''])));
  const rc = hive.readLedger().find((c) => c.id === opened()[0].reviewCard);
  assert.equal(rc?.reviewOf?.head, tip);
  assert.notEqual(hive.readLedger().find((c) => c.id === 'c1').review?.reviewCard, 'rvgone');
});

test('T3e: closing a review card whose source holds a stored accept still unblocks its dependents', async (t) => {
  const f = await floor(t, { report: 'accept', rcStatus: 'doing' });
  f.hive.writeTasks([...f.hive.readLedger(), {
    id: 'dep', title: 'dep', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: ['rc1'],
    createdAt: '2026-12-10T10:00:00.000Z', brief: 'b', assignee: 'bulbasaur', blockedReason: 'dependsOn'
  }]);
  f.hive.patchTask('rc1', { status: 'done', merge: false, result: 'closed' });
  assert.equal(f.logs('review-accept-reapplied').length, 1, 'the stored accept was applied');
  assert.equal(f.card('dep').status, 'todo', 'the close tail ran: the dependent is unblocked');
});
