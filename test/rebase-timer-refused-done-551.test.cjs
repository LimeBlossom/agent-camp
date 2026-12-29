'use strict';

// Card 551, review send-back 1: a done the harness holds or refuses is not a silent worker, and a restart or a
// precheck refusal must not drop the approved merge.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  test, BRANCH, TARGET, TIMER_NEVER_FIRES_MS, TOKENS_FIELD, expireHeldRebase, git, commit, makeRepos, floor
} = require('../test-support/approved-merge-fixture.cjs');
const { reviewerOf, restart } = require('../test-support/approved-merge-resume-fixture.cjs');

const DONE = `c rebased: branch ${BRANCH}. tests: 5/5 pass`;
const LONG_AGO_MS = 2 * 3600000;

/** Lime said yes, the cherry-pick tests went red on the moved target, and the rebase was asked for long ago. */
async function askedLongAgo(t) {
  const repos = makeRepos(t, { campSuite: true });
  // Red on the moved target while `green` is missing, so a test can make the done's precheck fail.
  const green = path.join(repos.tmp, 'green');
  commit(repos.wt, 'test/feature.test.cjs', `const fs = require('node:fs');
require('node:test')('no other file', () => require('node:assert/strict').ok(fs.existsSync(${JSON.stringify(green)}) || !fs.existsSync('other.txt')));
`);
  const f = await floor(t, repos, { camp: true, rebaseTimeoutMs: TIMER_NEVER_FIRES_MS, card: { branch: BRANCH } });
  commit(repos.repo, 'other.txt', 'moved\n');
  f.answer('good');
  await f.idle();
  const action = f.get().approveAction;
  assert.ok(action.pendingRebase, 'the rebase was asked for');
  const requestedAt = new Date(Date.now() - LONG_AGO_MS).toISOString();
  f.hive.patchTask('c', { approveAction: { ...action, pendingRebase: { ...action.pendingRebase, requestedAt } } });
  git('-C', repos.wt, 'rebase', '-q', TARGET);
  fs.writeFileSync(green, '');
  return { repos, f, green };
}

/** The 30 minutes count from here: the later of the request and the last restart of the wait. */
function assertNewWait(f) {
  const held = f.get().approveAction?.pendingRebase;
  assert.ok(held, 'the held merge stays on the card');
  assert.ok(f.get().limeApproval, "Lime's approval stays on the card");
  const from = Date.parse(held.waitFrom ?? held.requestedAt);
  assert.ok(Date.now() - from < LONG_AGO_MS / 2, 'the worker has a new wait');
  assert.equal(f.hive.rebaseTimers.has('c'), true);
}

test('a done held for a typecheck re-run past 30 minutes keeps the held merge', async (t) => {
  const { f } = await askedLongAgo(t);
  const outbox = path.join(f.home, 'hive', 'agents', 'w1', 'outbox');
  f.hive.holdDoneForPiece('c', 'typecheckRun', { from: 'w1', full: path.join(outbox, 'h.json'), archived: path.join(outbox, '.h.json') });
  expireHeldRebase(f);
  assert.ok(f.get().approveAction?.pendingRebase, 'the held merge stays on the card');
  assert.ok(f.get().limeApproval);
});

test('a precheck refusal mailed to the worker starts a new wait', async (t) => {
  const { f, green } = await askedLongAgo(t);
  fs.unlinkSync(green);
  await f.workerDone(DONE);
  assert.equal(f.hive.logTail(500).filter((e) => e.kind === 'done-refused-precheck').length, 1);
  assertNewWait(f);
});

test('a precheck refusal of a done replayed after its review keeps the approval', async (t) => {
  const { f, repos, green } = await askedLongAgo(t);
  await f.hive.ensureAgent({ id: 'rv', name: 'Sprig', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.hive.setMergeReviewer(reviewerOf({}, { settles: 'clean' }));
  f.hive.patchTask('c', { reviewPassed: { repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: repos.base, step: 1 } });
  await f.workerDone(DONE);
  const [rc] = f.hive.openReviewCardsOf('c');
  assert.ok(rc, 'the done is in review');
  fs.unlinkSync(green);
  commit(repos.repo, 'more.txt', 'more\n');
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  f.hive.reviewAccept(f.get(), rc, { card: 'c', head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'seen' }], tokens: TOKENS_FIELD, leftovers: [] }, 'rv');
  await f.hive.routeSettled();
  await f.idle();
  assert.equal(f.hive.logTail(500).filter((e) => e.kind === 'done-refused-precheck').length, 1);
  assertNewWait(f);
});

test('a restart that drops a base-check hold gives the worker a new wait to resend', async (t) => {
  const { f, repos } = await askedLongAgo(t);
  f.hive.heldDones.set('c', [{ from: 'w1', full: 'x', archived: 'y' }]);
  f.hive.saveHeldState();
  const g = await restart(f, repos);
  g.hive.restoreHeldState();
  g.hive.resumeApprovedRebaseTimers();
  assertNewWait(g);
});
