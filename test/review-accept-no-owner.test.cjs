'use strict';

// An accept on a released card that names no worker (assignee '', handedOff.by null, no releasedBy) used to set
// reviewPassed and then drop the replay without a log, a mail or a merge (12 cards, Dec 11). The replay now goes out
// under the done's sender; with no worker at all the Boss is told; a restart re-runs an accept that was left unapplied.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { ID, A, git, commit, floor, orphan, pooled, heldByW1, mailText, quiet } = require('../test-support/review-floor.cjs');

test('an accept on a card that names no worker merges through the done sender', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.driveToReview();
  orphan(f, () => ({}));
  f.report(f.accept());
  await f.until(() => f.isDone(), 'the card to close', 30000);
  assert.ok(f.onBase(head), 'the accepted branch merged');
  assert.equal(f.card().assignee, 'w1', 'the closed card is attributed to the done sender');
});

test('an accept on a card with no worker at all tells the Boss instead of going quiet', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.driveToReview();
  const reg = f.hive.registry(); reg.agents.w1.archived = true; fs.writeFileSync(path.join(f.hive.root(), 'registry.json'), JSON.stringify(reg)); // the done's own branch is w1/..., so w1 must be gone for the card to have no worker
  orphan(f, (c) => ({ review: { ...c.review, done: { ...c.review.done, from: undefined } } }));
  f.report(f.accept());
  await f.until(async () => (await f.logs()).some((r) => r.kind === 'review-boss-exception' && r.id === ID), 'a Boss exception', 15000);
  assert.ok(!f.onBase(head), 'nothing merged');
  assert.match(f.bossText(), /no worker to replay/);
});

test('a restart re-runs an accept that set nothing and merges once', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.driveToReview();
  orphan(f, () => ({}));
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!(f.card().reviewHistory || []).length && !f.openReview(), 'the accept to land', 15000);
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, reviewPassed: undefined } : c)));
  f.hive.stopRouter?.();
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the card to close after the restart', 30000);
  assert.ok(f.onBase(head), 'the accepted branch merged');
  const again = await f.restart();
  await again.resumeReviewWaits();
  await again.flushWrites();
  assert.equal((await f.logs()).filter((r) => r.kind === 'review-accept-reapplied' && r.id === ID).length, 1, 'reapplied once');
});

// Lime's approval is for one branch: the same patch ids reviewed on another branch are not covered, so the accept asks the Boss.
for (const [name, approvedBranch, held] of [['another branch', 'w1/other-branch', true], ['the same branch', A, false]]) {
  test(`an accept with Lime's approval recorded for ${name} ${held ? 'holds for the Boss' : 'is covered'}`, async (t) => {
    const { patchIds } = loadTs('src/main/approvedMerge.ts');
    const f = await floor(t, { legacy: true, typed: true });
    const head = f.head();
    await f.driveToReview();
    // Quiesce first: no router tick or in-flight pass may still hold a stale ledger when the approval is written.
    f.hive.stopRouter?.();
    try { await f.hive.routeSettled(); } catch { /* quiet */ }
    await f.hive.flushWrites();
    const ids = patchIds(f.repo, `${f.base}..${head}`);
    assert.ok(ids && ids.length, 'the branch has patch ids');
    const at = new Date().toISOString();
    f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? {
      ...c, approvalRequired: true, approvalHeldAt: new Date(Date.now() - 1000).toISOString(),
      limeApproval: { head, patchIds: ids, answeredAt: at, branch: approvedBranch, repo: f.repo, target: f.base }
    } : c)));
    f.hive.stopRouter?.();
    await f.reaccept();
    await f.hive.flushWrites();
    const routed = (await f.logs()).some((r) => r.kind === 'boss-hold-routed' && r.id === ID && r.cause === 'approval');
    assert.equal(routed, held, held ? 'the mismatched approval did not cover the accept' : 'the matching approval covered the accept');
  });
}

test('a merge declined because the target moved gives the card back, and the rebased done is accepted', async (t) => {
  const f = await pooled(t);
  commit(f.repo, 'other.txt', 'another card landed\n');
  f.report(f.accept());
  await f.until(() => /Rebuild on top of main/.test(mailText(f, 'w1') + (f.card().notes || '')), 'the rebuild ask');
  await quiet(f);
  heldByW1(f);
  git('-C', f.wts[A], 'rebase', '-q', 'main');
  const head = f.head();
  f.done();
  await f.until(() => f.isDone() || !!f.openReview(), 'the rebased done to be taken');
  if (!f.isDone()) { f.report(f.accept()); await f.until(() => f.isDone(), 'the card to close'); }
  assert.ok(f.onBase(head), 'the rebased head merged');
});

test('a branch that moved after review gives the card back to the sender of the done', async (t) => {
  const f = await pooled(t);
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!f.card().reviewPassed, 'the accept to land');
  await quiet(f);
  commit(f.wts[A], 'late.txt', 'a commit after the review\n');
  // The replayed done meets the moved branch at the merge itself, as it did on 691 once its suite had finished.
  f.hive.autoFfMergeOnDone('w1', { to: 'boss', act: 'done', cardId: ID, subject: ID + ' done', body: f.doneBody(), replay: true });
  await quiet(f);
  assert.match(mailText(f, 'w1') + (f.card().notes || ''), /moved since review/);
  heldByW1(f);
});

test('a branch that moved after review on a card that names nobody goes back to the sender of the done', async (t) => {
  const f = await pooled(t);
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!f.card().reviewPassed, 'the accept to land');
  await quiet(f);
  orphan(f, () => ({ releasedBy: 'w1' })); // what the replay writes on a card that names nobody; it is not an owner
  commit(f.wts[A], 'late.txt', 'a commit after the review\n');
  // The branch moved while the replayed done's suite ran, so the merge itself meets it.
  f.hive.autoFfMergeOnDone('w1', { to: 'boss', act: 'done', cardId: ID, subject: ID + ' done', body: f.doneBody(), replay: true });
  await quiet(f);
  assert.match(mailText(f, 'w1') + (f.card().notes || ''), /moved since review/);
  heldByW1(f);
});

// The sender has moved on to another card by the time the ask lands. The pool takes a todo card off a busy worker, but
// not one that was given back for that worker's done: neither the ask nor a later sweep may re-queue it. A batch card
// still names its worker when the ask lands, the one case where it was still a pool card.
for (const [name, opts, extra] of [
  ['whose hand-off names the sender', {}, null],
  ['that names nobody', {}, () => ({})],
  ['of a small batch', { batch: true }, null]
]) {
  test(`a busy sender keeps a card ${name} when asked for a fresh done`, async (t) => {
    const f = await pooled(t, opts);
    if (!opts.batch) f.hive.writeTasks([...f.ledger(), { id: 'next-card', title: 'Next', status: 'doing', assignee: 'w1', project: f.project }]);
    f.hive.setLiveAgentSource(() => ['w1']);
    if (extra) orphan(f, extra);
    commit(f.repo, 'other.txt', 'another card landed\n');
    f.report(f.accept());
    await f.until(() => /Rebuild on top of main/.test(mailText(f, 'w1') + (f.card().notes || '')), 'the rebuild ask');
    await quiet(f);
    heldByW1(f);
    f.hive.reclaimUnavailablePoolCards();
    heldByW1(f);
  });
}

test('a head that moved before the accept gives the card back to the sender of the done', async (t) => {
  const f = await pooled(t);
  const review = f.accept();
  commit(f.wts[A], 'late.txt', 'a commit during the review\n');
  f.report(review);
  await f.until(() => /has moved to/.test(String(f.card().notes)), 'the moved ask');
  await quiet(f);
  heldByW1(f);
  // The stamp still named the worker: the ask is a card move, never mail into a live session (card 2478).
  assert.doesNotMatch(mailText(f, 'w1'), /has moved to/);
});

const declined = { cause: 'merge', repo: 'r', branch: A, target: 'main', reason: 'main tree is dirty', cardId: ID };

test('a rebuild ask on a card another worker holds keeps the claim and mails the holder', async (t) => {
  const f = await floor(t, { typed: true });
  await f.hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: f.home });
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, assignee: 'w2' } : c)));
  f.hive.declineToCard(declined, 'w1', '');
  await quiet(f);
  assert.equal(f.card().assignee, 'w2');
  assert.match(mailText(f, 'w2'), /Merge of/);
  assert.doesNotMatch(mailText(f, 'w1'), /Merge of/);
});

test('a rebuild ask never gives the card to an archived worker', async (t) => {
  const f = await pooled(t);
  const reg = f.hive.registry(); reg.agents.w1.archived = true; fs.writeFileSync(path.join(f.hive.root(), 'registry.json'), JSON.stringify(reg));
  f.hive.declineToCard(declined, 'w1', '');
  await quiet(f);
  assert.notEqual(f.card().assignee, 'w1');
  assert.doesNotMatch(mailText(f, 'w1'), /Merge of/);
});

test('a Boss assignment on a card still stamped for review sticks', async (t) => {
  const f = await pooled(t);
  f.bossPatch({ assignee: 'w1' });
  await quiet(f);
  heldByW1(f);
  assert.equal(f.hive.openReviewCardsOf(ID).length, 0, 'the review the assignment ended can merge nothing');
});

// A send that skips the step leaves a released card with nobody: every card move for harness work is named here.
test('no rebuild or resend ask moves a card outside the shared step', () => {
  const dir = path.join(__dirname, '../src/main');
  const movers = {};
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const calls = fs.readFileSync(path.join(dir, name), 'utf8').match(/\b(this|hive)\.cardMove\(/g);
    if (calls) movers[name] = calls.length;
  }
  assert.deepEqual(movers, {
    'hiveAutoMerge.ts': 1, // the no-visual-PASS hold names the sender's own card; the review that follows the done hands it back
    'hiveRework.ts': 1, // askForFreshDone itself
    'hiveMerge.ts': 1, // the approved-merge rebase names its own owner and keeps it
    'hiveTaskMessages.ts': 1 // a Unity job's result, which asks for no done
  }, 'ask for a rebuild or a fresh done with askForFreshDone');
});
