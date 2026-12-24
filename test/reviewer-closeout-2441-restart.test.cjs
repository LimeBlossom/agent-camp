'use strict';

// Card 2441 reviewer close-out: restart, reviewer availability, role limits. Floor and design notes: test-support/reviewer-closeout-2441-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { planPoolClaim, computeWaitingOn, TARGET, BRANCH, ID, REVIEWER, sleep, waitFor, quiet, git, CARD, DONE_STORED, floor } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const { logText } = require('../test-support/hive-log.cjs');

// A restart drains the old hive first: two hives working one home and one ledger is a race the real Camp never has.
const restart = async (f) => { await quiet(f); f.hive = await f.open(); };

// ---- restart and reviewer availability ------------------------------------

test('T18b: a Camp restart with a review card open loses nothing; the accept merges and closes from stored state', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  await restart(f);
  f.report(f.accept());
  await waitFor(() => f.card().status === 'done', 'the close after restart');
  await quiet(f);
  assert.deepEqual(f.bossMail(), []);
});

test('T18a: a restart while the merge review ran reruns it and opens the review card', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'merge-review', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED } }]);
  await restart(f);
  await f.hive.resumeReviewWaits();
  await f.waitReview();
  assert.equal(f.openReview().reviewOf.head, head);
});

test('T18c: a restart after an accept but before the merge resumes the merge and closes the card', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const report = f.accept();
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage }]);
  await restart(f);
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the resumed merge');
  assert.ok(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '');
  await quiet(f);
  assert.deepEqual(f.bossMail(), []);
});

test('T18e: a restart with the accepted head already on the target closes the card and opens no review', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const report = f.accept();
  git('-C', f.repo, 'merge', '-q', '--ff-only', BRANCH);
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage }]);
  await restart(f);
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the close of the already-merged card');
  await quiet(f);
  assert.equal(f.reviewCards().length, 0, 'no review card opens for work that is accepted and merged');
  assert.match(String(f.card().result), /was already on/);
  await quiet(f);
  assert.deepEqual(f.bossMail(), []);
});

test('T18f: an accepted done declined for lacking a test line is not replayed at the next restart', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const report = f.accept();
  const accepted = { ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage };
  f.hive.writeTasks([{ ...accepted, replayDecline: { head, reason: 'done message is missing a verbatim test result line' } }]);
  await restart(f);
  await f.hive.resumeReviewWaits();
  await quiet(f);
  assert.equal(f.card().status, 'todo', 'nothing was replayed: still handed off to review (card 3390 stores it todo)');
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.inbox('w1').length, 0, 'the worker is not mailed again');
  // A decline recorded at an older head does not hold back the accept at the current one.
  f.hive.writeTasks([{ ...accepted, replayDecline: { head: f.base, reason: 'old' } }]);
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the replay at a head with no recorded decline');
});

test('T18d: a reviewer archived after its accept does not strand the card: the resumed merge still runs and closes it', async (t) => {
  const f = await floor(t, { reviewer: 'archived' });
  const head = f.head();
  const report = f.accept();
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage }]);
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the resumed merge');
  assert.ok(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '');
  assert.notEqual((f.card().review || {}).stage, 'no-reviewer', 'an accepted card never enters the no-reviewer wait');
  await quiet(f);
  assert.deepEqual(f.bossMail(), []);
});

test('T19: an unavailable reviewer leaves the review card waiting on it: never pool-claimed, never sent to the Boss', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  await quiet(f);
  const rc = f.openReview();
  const claim = planPoolClaim(f.ledger(), { workers: [{ id: 'w2', dormant: false, live: true, idle: true, restorable: true, kinds: ['code', 'review'], projects: ['PokeCamp'] }] });
  assert.notEqual(claim && claim.cardId, rc.id, 'a pool worker never claims a review card');
  assert.equal(f.openReview().assignee, REVIEWER);
  const wait = computeWaitingOn(f.card(), f.ledger()).find((w) => w.kind === 'review');
  assert.ok(wait, 'typed review wait');
  await quiet(f);
  assert.deepEqual(f.bossMail(), []);
});

test('T22: merge-review findings landing on an open card under review join its review card, not the Boss inbox', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  await quiet(f);
  const sha = f.head();
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, merges: [{ sha, repo: f.repo, target: TARGET }] } : c)));
  fs.writeFileSync(path.join(f.home, 'hive', 'merge-review-scorecard.json'), JSON.stringify([{ id: sha.slice(0, 9) + '#1', head: sha, repo: f.repo, text: 'landed finding' }]));
  f.hive.recordLandedFindings([{ id: sha.slice(0, 9) + '#1', text: 'landed finding' }]);
  assert.ok(JSON.stringify(f.openReview().reviewOf.findings || []).includes(sha.slice(0, 9) + '#1'));
  await quiet(f);
  assert.deepEqual(f.bossMail(), []);
});

// ---- card 2446: the role's limits are enforced ----

test('2446: a reviewer done on its review card with no review object is refused to the reviewer, listing what is missing', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  f.report({ head: f.head(), verdict: 'accept' }, { review: undefined, body: 'looks fine to me' });
  await waitFor(() => f.inbox(REVIEWER).some((m) => /typed review object/.test(m.body || '')), 'the refusal');
  await quiet(f);
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.openReview().id, rc.id);
  await quiet(f);
  assert.deepEqual(f.bossMail(), []);
});

test('2446: an empty needs_boss reason is refused to the reviewer and nothing merges', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ needs_boss: { reason: '' } }));
  await waitFor(() => f.inbox(REVIEWER).some((m) => /needs_boss/.test(m.body || '')), 'the refusal of an empty reason');
  await quiet(f);
  assert.equal(f.tip(), f.base);
});

test('2446: the router drops the reviewer\'s mail to a worker with a drop row naming the rule; mail to the Boss is delivered', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept(), { to: 'w1', act: 'inform', cardId: undefined, subject: 'a word with the worker' });
  const logRows = () => logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  await waitFor(() => logRows().some((r) => r.kind === 'drop' && /reviewer-mail-boss-only/.test(r.reason || '')), 'the drop row');
  await quiet(f);
  assert.deepEqual(f.inbox('w1').filter((m) => m.subject === 'a word with the worker'), []);
  f.report(f.accept(), { to: 'boss', act: 'inform', cardId: undefined, subject: 'a word with the boss' });
  await waitFor(() => f.inbox('god-1').some((m) => m.subject === 'a word with the boss'), 'mail to the Boss');
});

test('1213: a reviewer outbox file with a rework field is refused to the reviewer, naming patch_card and that nothing moved', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept(), { to: 'w1', act: 'inform', cardId: undefined, subject: 'a send back', rework: 'some-card' });
  await waitFor(() => f.inbox(REVIEWER).some((m) => /patch_card/.test(m.body || '') && /not moved/.test(m.body || '')), 'the refusal naming patch_card');
  await quiet(f);
  assert.deepEqual(f.inbox('w1').filter((m) => m.subject === 'a send back'), []);
});
