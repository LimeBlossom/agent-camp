'use strict';

// Card camp-verdicts-close-skips-accepted-head: a merged card whose findings are settled by an accept of a new commit
// closed on the old merge and never merged that commit (card 646: tip 8d9450fe5 not on the target).

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CARD, git, floor, addCommit, floorOpen } = require('../test-support/accepted-review-5582-fixture.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const BRANCH = `tepig/${CARD}`;

/** A card merged once (the fixture's tip), with a finding, and a fix commit on the branch that the target lacks. */
async function mergedWithFinding(t) {
  const f = await floor(t);
  floorOpen(f);
  f.hive.campSuiteRunner = async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' });
  const fixed = addCommit(f.repo, BRANCH, 'finding-fix.txt');
  const finding = `${f.tip.slice(0, 9)}#1`;
  f.hive.writeTasks([{
    ...f.card(), assignee: 'tepig', steps: [{ title: 'implement', kind: 'code' }], stepsDone: [], branch: BRANCH,
    merges: [{ sha: f.tip, repo: f.repo, target: 'lime/local' }],
    // The first accept merged: the card still carries it, as card 646 did when the second accept arrived.
    reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: f.tip }, replayedHead: f.tip, coverage: [{ step: 1, evidence: 'the diff' }], mergeReview: { findings: [{ id: finding, text: 'fix the thing' }] }
  }]);
  return { ...f, fixed, finding };
}

const onTarget = (f, sha) => { try { git(f.repo, 'merge-base', '--is-ancestor', sha, 'lime/local'); return true; } catch { return false; } };

/** The state at the moment the reviewer's verdicts are recorded: the accept is on the card, the merge has not run. */
function acceptAndSettle(f, head) {
  f.hive.patchTask(CARD, { reviewHistory: [{ round: 1, verdict: 'accept', head, repo: f.repo, branch: BRANCH, target: 'lime/local', by: 'sprig' }] });
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
}

function rowsOfKind(f, kind) {
  return logText(f.hive).split('\n').filter((l) => l.includes(`"${kind}"`));
}

/** The reviewer's typed accept on the card's review card, routed as the harness gets it. */
async function reviewerAccepts(f, head) {
  const rc = f.hive.openReviewCard(CARD, { repo: f.repo, branch: BRANCH, target: 'lime/local', head, worktree: '' });
  assert.ok(rc, 'no review card opened');
  const id = typeof rc === 'string' ? rc : rc.id;
  const outbox = path.join(f.hive.root(), 'agents', 'sprig', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, 'report.json');
  fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', cardId: id, subject: 'review', body: 'accept', review: {
    card: CARD, head, verdict: 'accept', fixes: [], escalate: false, findings: [], leftovers: [], coverage: [{ step: 1, evidence: 'read the diff' }], reviewVerdicts: { [f.finding]: 'fixed' }, tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }
  } }));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
}

test('an accept of an unmerged head that also settles the findings does not close the card on the old merge', async (t) => {
  const f = await mergedWithFinding(t);
  acceptAndSettle(f, f.fixed);
  assert.notEqual(f.card().status, 'done');
  assert.ok(rowsOfKind(f, 'accept-not-landed').length > 0);
});

test('that accept goes through the merge gate and the card closes after the merge', async (t) => {
  const f = await mergedWithFinding(t);
  await reviewerAccepts(f, f.fixed);
  assert.equal(rowsOfKind(f, 'review-accept-replayed').length, 1);
  assert.ok(onTarget(f, f.fixed), 'the accepted commit is not on the target');
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an accepted head already on the target closes as today', async (t) => {
  const f = await mergedWithFinding(t);
  git(f.repo, 'merge', '-q', '--ff-only', f.fixed);
  acceptAndSettle(f, f.fixed);
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('the same patch on the target under another hash closes as today', async (t) => {
  const f = await mergedWithFinding(t);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'other\n');
  git(f.repo, 'add', 'other.txt');
  git(f.repo, 'commit', '-qm', 'other');
  git(f.repo, 'cherry-pick', f.fixed);
  assert.equal(onTarget(f, f.fixed), false);
  acceptAndSettle(f, f.fixed);
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('when git cannot answer the card stays open, and the minute retry closes it once git can and the head landed', async (t) => {
  const f = await mergedWithFinding(t);
  const real = f.hive.ffMergeDeps;
  f.hive.setFfMergeDeps({ ...real, git: () => ({ status: 128, stdout: '', stderr: 'fatal: broken' }) });
  acceptAndSettle(f, f.fixed);
  assert.notEqual(f.card().status, 'done');
  await f.hive.retryInfraHolds();
  assert.notEqual(f.card().status, 'done');
  f.hive.setFfMergeDeps(real);
  git(f.repo, 'merge', '-q', '--ff-only', f.fixed);
  await f.hive.retryInfraHolds();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('the replayed-done close refuses an accepted head the target lacks', async (t) => {
  const f = await mergedWithFinding(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: f.fixed } }]);
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  // Both callers mark the merge first, which stamps replayedHead with the accept whatever head merged.
  f.hive.markCardMerged(CARD, f.tip, 'lime/local');
  assert.equal(f.card().replayedHead, f.fixed);
  assert.equal(f.hive.closeReplayedReviewDone(CARD, f.tip, 'lime/local', true), 'refused');
  assert.notEqual(f.card().status, 'done');
});

test('a harness merge that rebased the accept into different patches still counts as landed', async (t) => {
  const f = await mergedWithFinding(t);
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: f.fixed } }]);
  const before = git(f.repo, 'rev-parse', 'lime/local').trim();
  // A rebase whose changed context altered the patch: the same author, date and subject, another patch.
  git(f.repo, 'cherry-pick', f.fixed);
  fs.writeFileSync(path.join(f.repo, 'context.txt'), 'context\n');
  git(f.repo, 'add', 'context.txt');
  git(f.repo, 'commit', '-q', '--amend', '--no-edit');
  const rebased = git(f.repo, 'rev-parse', 'HEAD').trim();
  f.hive.recordAutoMergeSuccess('tepig', 'boss', { repo: f.repo, branch: BRANCH, head: rebased, before, target: 'lime/local', testLine: 'ok', cardId: CARD });
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('an older tip that landed by cherry-pick does not count as the accept', async (t) => {
  const f = await mergedWithFinding(t);
  const later = addCommit(f.repo, BRANCH, 'second-fix.txt');
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: later } }]);
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'other\n');
  git(f.repo, 'add', 'other.txt');
  git(f.repo, 'commit', '-qm', 'other');
  git(f.repo, 'cherry-pick', f.fixed);
  const copy = git(f.repo, 'rev-parse', 'HEAD').trim();
  f.hive.markCardMerged(CARD, copy, 'lime/local');
  assert.equal(f.hive.closeReplayedReviewDone(CARD, copy, 'lime/local', true), 'refused');
  assert.notEqual(f.card().status, 'done');
});

test('a send-back after the accept voids it, so a rewritten fix that merged can close', async (t) => {
  const f = await mergedWithFinding(t);
  f.hive.patchTask(CARD, {
    reviewPassed: undefined,
    reviewHistory: [{ round: 1, verdict: 'accept', head: f.fixed, repo: f.repo, branch: BRANCH, target: 'lime/local', by: 'sprig', at: '2026-12-13T10:00:00.000Z' }],
    sendBackHistory: [{ answer: 'conflicts, redo it', when: '2026-12-13T11:00:00.000Z' }]
  });
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('a replayed close held on git is retried as a replayed close, push included', async (t) => {
  const f = await mergedWithFinding(t);
  f.hive.writeTasks([{ ...f.card(), mergeReview: undefined, reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: f.fixed } }]);
  git(f.repo, 'merge', '-q', '--ff-only', f.tip);
  const real = f.hive.ffMergeDeps;
  f.hive.setFfMergeDeps({ ...real, git: () => ({ status: 128, stdout: '', stderr: 'fatal: broken' }) });
  assert.equal(f.hive.closeReplayedReviewDone(CARD, f.tip, 'lime/local', true), 'refused');
  f.hive.setFfMergeDeps(real);
  git(f.repo, 'merge', '-q', '--ff-only', f.fixed);
  await f.hive.retryInfraHolds();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(rowsOfKind(f, 'review-held-done-closed').length, 1);
  assert.equal(rowsOfKind(f, 'paperwork-auto-close').length, 0);
});
