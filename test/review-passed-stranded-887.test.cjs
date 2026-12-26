'use strict';

// Card task-20261215132618-887: a pool card that passed review always has a path forward. Four producers left it
// todo, unassigned and carrying reviewPassed, which poolWorkError refuses to claim: a declined released card
// (returnDeclinedToPool read only the owner), a boss-hold rebase of an ownerless card, routeReviewWait route 'pool'
// (toPool kept reviewPassed), and data already on disk (resumeReviewWaits sweep at startup).

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { poolWorkError } = loadTs('src/shared/poolCard.ts');

const HEAD = 'c'.repeat(40);

function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-887-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const ledger = path.join(home, 'hive', 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks }));
  const hive = new HiveManager(() => home);
  hive.knownPoolWorkers = () => new Set(['wally']);
  const card = (id) => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks.find((c) => c.id === id);
  const rows = async () => {
    await hive.appends?.flush?.();
    return logText(hive).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  return { hive, home, card, rows };
}

/** A released pool card that passed review: no assignee, handed-off author nulled, releasedBy names the worker. */
const stranded = (extra = {}) => ({
  id: 'p1', title: 'p1', status: 'todo', assignment: 'pool', assignee: '', priority: 'medium', project: 'PokeCamp',
  handedOff: { by: null }, releasedBy: 'wally',
  reviewPassed: { head: HEAD, branch: 'wally/p1' },
  ...extra
});

function assertNotStranded(c, author) {
  assert.equal(c.reviewPassed, undefined, 'reviewPassed cleared');
  assert.equal(c.review, undefined, 'review cleared');
  assert.equal(c.status, 'todo');
  assert.ok(!c.assignee, 'no assignee');
  assert.equal(c.preferredAssignee, author, 'the author is the claim hint');
  assert.equal(poolWorkError(c), undefined, 'the pool can claim it again');
}

test('row 1: returns true; todo, assignee "", reviewPassed gone, preferredAssignee W, log suite-decline-pooled', async (t) => {
  const f = floor(t, [stranded({ review: { by: 'lime', requestedAt: new Date().toISOString() } })]);
  const d = { branch: 'wally/p1', reason: 'suite red', cardId: 'p1', head: HEAD };
  assert.equal(f.hive.returnDeclinedToPool(d, 'wally'), true);
  assertNotStranded(f.card('p1'), 'wally');
  assert.ok((await f.rows()).some((r) => r.kind === 'suite-decline-pooled' && r.id === 'p1'));
});

test('row 1: other worker false; owned card unchanged', (t) => {
  const f = floor(t, [stranded(), { id: 'o1', title: 'o1', status: 'todo', assignment: 'pool', assignee: 'wally', priority: 'medium', project: 'PokeCamp' }]);
  assert.equal(f.hive.returnDeclinedToPool({ branch: 'x/p1', reason: 'r', cardId: 'p1', head: HEAD }, 'someone-else'), false);
  assert.equal(f.card('p1').reviewPassed?.head, HEAD, 'refused: card untouched');
  assert.equal(f.hive.returnDeclinedToPool({ branch: 'wally/o1', reason: 'r', cardId: 'o1', head: HEAD }, 'wally'), true);
  assert.equal(f.card('o1').preferredAssignee, 'wally');
});

test('row 2: requeued + log row; skipped with review.by, assignee, queued outbox done, done, non-pool; second run idempotent', async (t) => {
  const f = floor(t, [
    stranded(),
    stranded({ id: 'keep-review', replayedHead: HEAD, review: { by: 'lime', requestedAt: new Date().toISOString() } }),
    stranded({ id: 'keep-owned', assignee: 'wally' }),
    stranded({ id: 'keep-done', status: 'done' }),
    stranded({ id: 'keep-outbox' })
  ]);
  const outbox = path.join(f.home, 'hive', 'agents', 'wally', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, 'review-accepted-keep-outbox.json'), '{}');
  await f.hive.resumeReviewWaits();
  assertNotStranded(f.card('p1'), 'wally');
  assert.equal(f.card('keep-owned').reviewPassed?.head, HEAD);
  assert.equal(f.card('keep-done').reviewPassed?.head, HEAD);
  assert.equal(f.card('keep-outbox').reviewPassed?.head, HEAD, 'a queued outbox done is the replay: leave it');
  assert.equal(f.card('keep-review').review?.by, 'lime', 'a live review wait is not stranded');
  const logged = (await f.rows()).filter((r) => r.kind === 'review-passed-stranded-requeued');
  assert.deepEqual(logged.map((r) => r.id), ['p1']);
  await f.hive.resumeReviewWaits();
  assert.equal((await f.rows()).filter((r) => r.kind === 'review-passed-stranded-requeued').length, 1, 'second run is idempotent');
});

test('row 3: ownerless pool card with reviewPassed -> todo, no review, no reviewPassed (boss-hold rebase)', (t) => {
  const f = floor(t, [stranded({ bossTriage: { reason: 'stale branch', at: new Date().toISOString() } })]);
  assert.equal(f.hive.routeBossHold('p1', 'stale-branch', { reason: 'stale branch' }), true);
  const c = f.card('p1');
  assertNotStranded(c, 'wally');
  assert.equal(c.bossTriage, undefined);
});

test('row 4: ownerless pool card with reviewPassed -> todo, no review, no reviewPassed; owned-card path unchanged (routeReviewWait pool)', (t) => {
  const f = floor(t, [stranded({ review: { by: 'lime', requestedAt: new Date().toISOString() } })]);
  assert.equal(f.hive.routeReviewWait('p1', { cause: 'tests-ready' }), 'pool');
  assertNotStranded(f.card('p1'), 'wally');
});

// Card task-20261225005724-lot3ey: the rebase of an approved merge on a released, review-passed card was refused as
// ownerless pool work, so the approval was dropped and Lime asked again instead of the author being asked to rebase.
for (const assignment of ['pool', 'manual']) {
  test(`an approved merge that needs a rebase goes back to the author of a released, passed ${assignment} card`, async (t) => {
    const action = { q: 'merge p1?', repo: '/r', worktree: '/w', branch: 'wally/p1', target: 'main', head: HEAD };
    const f = floor(t, [stranded({
      assignment, handedOff: { at: '2026-12-24T00:00:00.000Z', by: 'wally' }, approveAction: action,
      humanQA: [{ q: action.q, askedAt: '2026-12-24T00:00:00.000Z' }]
    })]);
    f.hive.settleApprovedMerge(f.card('p1'), action, 'good', { kind: 'needs-rebase', approvedHead: HEAD, patchIds: [], why: 'does not fast-forward' });
    const c = f.card('p1');
    const rows = await f.rows();
    assert.deepEqual(rows.filter((r) => r.kind === 'approved-merge-exception'), []);
    assert.equal(c.assignee, 'wally', 'the author is asked');
    assert.equal(c.assignment, 'manual', 'a held approval keeps the card out of the pool');
    assert.equal(c.status, 'todo');
    assert.equal(c.approveAction?.pendingRebase?.answer, 'good', 'the approval is held for the retry');
    assert.ok(c.humanQA.every((e) => !e.dismissedAt), 'the merge question is not dismissed');
    assert.ok(rows.some((r) => r.kind === 'approved-merge-rebase' && r.id === 'p1'));
  });
}

// Row 5: the live failed-merge-review path (reviewHold state 'failed' -> exception, infra review-service) on an ownerless passed card.
const approveAction = (extra = {}) => ({ q: 'merge p1?', repo: '/r', worktree: '/w', branch: 'wally/p1', target: 'main', head: HEAD, ...extra });
const stuck = (c) => !c.review && !c.approveAction && !c.assignee && c.status === 'todo' && !!c.reviewPassed;

test('row 5: failed merge review (review-service exception) never leaves a todo, unassigned reviewPassed card without a review wait', (t) => {
  const f = floor(t, [stranded({ approveAction: approveAction() })]);
  const task = f.card('p1');
  f.hive.settleApprovedMerge(task, task.approveAction, 'yes', { kind: 'exception', reason: 'the merge review of cccccccc failed, so the harness did not land it', infra: 'review-service' });
  const c = f.card('p1');
  assert.equal(stuck(c), false, 'held or routed, not stranded');
  assert.equal(c.approveAction?.infraHold?.cause, 'review-service', 'a first failure is a held approval the scan retries (and caps into a Lime ask)');
});

test('row 5b: the same exception past the infra-hold cap, and a non-infra exception, are not stranded either', (t) => {
  for (const attempt of [
    { kind: 'exception', reason: 'x', infra: 'review-service' },
    { kind: 'exception', reason: 'plain failure' }
  ]) {
    const old = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    const f = floor(t, [stranded({ approveAction: approveAction({ infraHold: { cause: 'review-service', kind: 'exception', reason: 'x', head: HEAD, firstAt: old, lastAt: old, attempts: 99, nextAt: old } }) })]);
    const task = f.card('p1');
    f.hive.settleApprovedMerge(task, task.approveAction, 'yes', attempt);
    assert.equal(stuck(f.card('p1')), false, JSON.stringify(attempt));
  }
});
