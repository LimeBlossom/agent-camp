'use strict';

// Card 551: the 30-minute rebase timer is about a silent worker. A done that is waiting for its review or the
// Camp suite is not silence, and an approved merge that could not land goes to the Boss, never back to Lime.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  test, BRANCH, TARGET, TIMER_NEVER_FIRES_MS, TOKENS_FIELD, expireHeldRebase, git, commit, makeRepos, floor
} = require('../test-support/approved-merge-fixture.cjs');
const { isCardBlocked } = require('../test-support/approved-merge-fixture.cjs');
const { reviewerOf, restart } = require('../test-support/approved-merge-resume-fixture.cjs');

const DONE = `c rebased: branch ${BRANCH}. tests: 5/5 pass`;
const openAsks = (card) => (card.humanQA ?? []).filter((e) => !e.a && !e.answeredAt && !e.dismissedAt);
const rows = (f, kind) => f.hive.logTail(500).filter((e) => e.kind === kind);

/** Lime said yes, the cherry-pick tests went red on the moved target, and the worker was asked to rebase. */
async function asked(t, { camp = true } = {}) {
  const repos = makeRepos(t, { campSuite: true });
  // Red on the moved target until `green` exists: the flag stands for the worker's rebase fixing things, with the
  // same patches, so the done passes its precheck and a test can turn the later full suite red again.
  const green = path.join(repos.tmp, 'green');
  commit(repos.wt, 'test/feature.test.cjs', `const fs = require('node:fs');
require('node:test')('no other file', () => require('node:assert/strict').ok(fs.existsSync(${JSON.stringify(green)}) || !fs.existsSync('other.txt')));
`);
  const f = await floor(t, repos, { camp, rebaseTimeoutMs: TIMER_NEVER_FIRES_MS, card: { branch: BRANCH } });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  assert.ok(f.get().approveAction.pendingRebase, 'the rebase was asked for');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  fs.writeFileSync(green, '');
  return { repos, f, green };
}

/** The Camp suite lane is busy with another job until release() is called. */
function busyLane(f) {
  let release;
  f.hive.holdSuiteLaneFor(false, new Promise((r) => { release = r; }));
  return () => release();
}

function assertStillHeld(f, mails) {
  assert.ok(f.get().approveAction?.pendingRebase, 'the held merge stays on the card');
  assert.ok(f.get().limeApproval, "Lime's approval stays on the card");
  assert.equal(f.bossMail().length, mails, 'the Boss hears nothing new');
  assert.deepEqual(openAsks(f.get()), [], 'Lime is not asked');
  assert.equal(rows(f, 'approved-merge-exception').length, 0);
}

/** Everything in flight has run: the queued suite job, the routing of its result and the landing. */
async function settle(f) {
  await f.hive.campSuiteLane;
  await f.hive.routeSettled();
  await f.hive.campSuiteLane;
  await f.hive.routeSettled();
  await f.idle();
}

/** A done sent and waiting in the suite queue, past its 30 minutes. */
async function queuedPastTimeout(t) {
  const made = await asked(t);
  const release = busyLane(made.f);
  const mails = made.f.bossMail().length;
  await made.f.workerDone(DONE);
  assert.equal(made.f.hive.campSuiteOutbox.size, 1, 'the done waits for the suite');
  expireHeldRebase(made.f);
  return { ...made, release, mails };
}

test('a done queued for the Camp suite past 30 minutes keeps the held merge, which then lands', async (t) => {
  const { f, repos, release, mails } = await queuedPastTimeout(t);
  assertStillHeld(f, mails);
  assert.equal(f.hive.rebaseTimers.has('c'), true, 'the wait starts over, for a done that is sent back');
  release();
  await settle(f);
  assert.equal(f.get().status, 'done');
  assert.equal(f.head(), git('-C', repos.wt, 'rev-parse', 'HEAD'));
  assert.deepEqual(openAsks(f.get()), []);
});

test('a suite that fails after the 30 minutes goes to the worker and keeps the approval', async (t) => {
  const { f, repos, green, release } = await queuedPastTimeout(t);
  const before = f.head();
  fs.unlinkSync(green);
  release();
  await settle(f);
  assert.equal(f.head(), before, 'a red head lands nothing');
  assert.ok(f.get().approveAction?.pendingRebase, 'the held merge stays on the card');
  assert.ok(f.get().limeApproval);
  assert.deepEqual(openAsks(f.get()), []);
  assert.match(f.get().notes, /Full Camp suite found regressions/, 'the card goes back to the worker with the failure');
  assert.equal(f.get().assignee, 'w1');
  assert.equal(f.hive.rebaseTimers.has('c'), true, 'the worker has a new wait');
  // The worker fixes it and rebases again, the same changes: it lands on the approval already given.
  fs.writeFileSync(green, '');
  commit(repos.repo, 'more.txt', 'more\n');
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  await f.workerDone(DONE);
  await settle(f);
  assert.equal(f.get().status, 'done');
  assert.equal(f.head(), git('-C', repos.wt, 'rev-parse', 'HEAD'));
  assert.deepEqual(openAsks(f.get()), []);
});

test('a silent worker: the Boss hears, Lime is not asked', async (t) => {
  const { f } = await asked(t);
  const mails = f.bossMail().length;
  expireHeldRebase(f);
  assert.equal(f.bossMail().length, mails + 1);
  assert.match(f.bossMail().at(-1).body, /no done/i);
  assert.equal(f.get().approveAction, undefined);
  assert.deepEqual(openAsks(f.get()), []);
  assert.notEqual(f.get().review?.by, 'lime');
  assert.equal(isCardBlocked(f.get(), [f.get()]), true, 'as the Boss mail says');
});

test("a done written before the rebase request is not the rebased head's done", async (t) => {
  const { f } = await asked(t);
  const old = path.join(f.home, 'hive', 'agents', 'w1', 'outbox', 'earlier.json');
  fs.writeFileSync(old, JSON.stringify({ to: 'boss', act: 'done', subject: 'c done', body: 'tests: 5/5 pass' }));
  const before = new Date(Date.parse(f.get().approveAction.pendingRebase.requestedAt) - 60_000);
  fs.utimesSync(old, before, before);
  expireHeldRebase(f);
  assert.equal(f.get().approveAction, undefined);
});

test('a Camp restart while the done waits in the queue keeps the held merge', async (t) => {
  const { f, repos } = await asked(t);
  busyLane(f);
  await f.workerDone(DONE);
  const g = await restart(f, repos);
  const mails = g.bossMail().length;
  g.hive.resumeApprovedRebaseTimers();
  expireHeldRebase(g);
  assertStillHeld(g, mails);
});

test('a done held for review past 30 minutes keeps the held merge, and the accept lands it', async (t) => {
  const { f, repos } = await asked(t);
  await f.hive.ensureAgent({ id: 'rv', name: 'Sprig', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  const mails = f.bossMail().length;
  // As in the field: the branch was accepted before Lime's yes, so the rebased head is reviewed before the queue.
  f.hive.setMergeReviewer(reviewerOf({}, { settles: 'clean' }));
  f.hive.patchTask('c', { reviewPassed: { repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: repos.base, step: 1 } });
  await f.workerDone(DONE);
  const [rc] = f.hive.openReviewCardsOf('c');
  assert.ok(rc, 'the done is in review');
  expireHeldRebase(f);
  assertStillHeld(f, mails);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  f.hive.reviewAccept(f.get(), rc, { card: 'c', head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'seen' }], tokens: TOKENS_FIELD, leftovers: [] }, 'rv');
  await settle(f);
  assert.equal(f.get().status, 'done');
  assert.equal(f.head(), head);
  assert.deepEqual(openAsks(f.get()), []);
});
