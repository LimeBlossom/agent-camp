'use strict';

// Card 537: a branch with merge commits lands by itself once Lime approved it and the target moved, when it merges
// cleanly and its checks are green. Anything else leaves the target alone.

const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { test, BRANCH, TARGET, PASS_TEST_FILE, RED_TEST, commit, floor, git, put } = require('../test-support/approved-merge-fixture.cjs');
const { passedAt } = require('../test-support/approved-merge-resume-fixture.cjs');
const { cleanMerge, ownMerge } = require('../test-support/own-merge-fixture.cjs');
const { RED, branchWithMerge, moveTarget, worktrees, gateOn, approve, retryHeld, rebaseDone, actionFor, assertLanded, rows, tipOf, describe } = require('../test-support/approved-merge-commits-fixture.cjs');
const { attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');

const conflictWith = (repos) => moveTarget(repos, 'src/feature.txt', 'a different feature\n');

test('clean merge lands with parents start and approved tip; clean merge closes the card', async (t) => {
  const repos = branchWithMerge(t, { testFile: PASS_TEST_FILE });
  const f = await floor(t, repos);
  const start = moveTarget(repos);
  const trees = worktrees(repos);
  await approve(f);
  assertLanded(f, repos, start);
  assert.equal(repos.remoteHead(), f.head(), 'the target was pushed');
  assert.equal(git('-C', repos.repo, 'show', 'HEAD:src/feature.txt'), 'feature work');
  assert.equal(git('-C', repos.repo, 'status', '--porcelain'), '', 'the checkout matches the new head');
  assert.equal(rows(f, 'approved-merge-rebase').length, 0, 'no rebase asked');
  assert.equal(f.bossMail().length, 1, 'the Boss hears the landing once');
  assert.doesNotMatch(f.bossMail()[0].body, /cherry-pick/i);
  assert.equal(rows(f, 'approved-merge').at(-1).mode, 'merge');
  assert.equal(worktrees(repos), trees, 'the scratch worktree is gone');
});

test('the worker mail of a merge landing names the merge', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  gateOn(f, repos);
  const start = moveTarget(repos);
  put(repos.wt, 'leftover.txt', 'uncommitted\n'); // The worker is only mailed when its worktree needs something.
  await approve(f);
  assertLanded(f, repos, start);
  const mail = f.hive.inbox('w1').filter((m) => /^MERGED c:/.test(m.subject));
  assert.equal(mail.length, 1);
  assert.ok(mail[0].body.includes(`merged as ${f.head().slice(0, 8)} after ${TARGET} moved, and the checks on the merge passed`), mail[0].body);
  assert.doesNotMatch(mail[0].body, /fast-forward|cherry-pick/i);
});

test('the worker mail names the merge when a restart cut the landing after it', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  moveTarget(repos);
  git('-C', repos.repo, 'merge', '-q', '--no-edit', BRANCH); // The landing of the process that died.
  put(repos.wt, 'leftover.txt', 'uncommitted\n');
  await approve(f);
  const mail = f.hive.inbox('w1').filter((m) => /^MERGED c:/.test(m.subject));
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /and the checks on the merge passed/);
  assert.doesNotMatch(mail[0].body, /fast-forward/i);
});

describe('conflict and red run set it: the approval waits as pendingRebase', () => {
  test('a conflict goes to the worker with the file named, before any test runs', async (t) => {
    const repos = branchWithMerge(t);
    const f = await floor(t, repos);
    const gate = gateOn(f, repos);
    const start = conflictWith(repos);
    const trees = worktrees(repos);
    await approve(f);
    assert.equal(f.head(), start);
    assert.equal(gate.runs.length, 0);
    assert.ok(f.get().approveAction?.pendingRebase, 'the approval waits for the rebase');
    assert.match(rows(f, 'approved-merge-rebase').at(-1).why, /src\/feature\.txt/);
    assert.equal(worktrees(repos), trees);
  });

  test('a red scoped test leaves the target and goes to the worker', async (t) => {
    const repos = branchWithMerge(t, { testFile: RED_TEST });
    const f = await floor(t, repos);
    const start = moveTarget(repos);
    const trees = worktrees(repos);
    await approve(f);
    assert.equal(f.head(), start);
    assert.ok(f.get().approveAction?.pendingRebase);
    assert.match(rows(f, 'approved-merge-rebase').at(-1).why, /tests are red/);
    assert.equal(worktrees(repos), trees);
  });
});

// ---- What lands is what was approved ----

test('unapproved tip refused with no gate run: work past the approved head', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const gate = gateOn(f, repos);
  commit(repos.wt, 'src/later.txt', 'not seen\n');
  const start = moveTarget(repos);
  await approve(f);
  assert.equal(f.head(), start);
  assert.equal(gate.runs.length, 0);
  assert.match(rows(f, 'approved-merge-exception').at(-1).reason, /does not cover/);
});

/** The first try is red, the branch then changes by `change`, and the worker's done retries it. */
async function retriedAfterRed(t, change) {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const gate = gateOn(f, repos, { verdict: (_plan, n) => (n === 1 ? RED : { ok: true, line: 'green' }) });
  moveTarget(repos);
  await approve(f);
  assert.equal(gate.runs.length, 1, 'the first try ran the gate');
  assert.ok(f.get().approveAction?.pendingRebase);
  change(repos);
  const start = moveTarget(repos, 'third.txt');
  await rebaseDone(f);
  return { repos, f, gate, start };
}

describe('retry with a clean target merge lands, other content is refused', () => {
  test('a retry whose only addition is a clean target merge lands on the same yes', async (t) => {
    const { repos, f, gate, start } = await retriedAfterRed(t, (repos) => cleanMerge(repos, 'second.txt'));
    assert.equal(gate.runs.length, 2);
    assertLanded(f, repos, start);
  });

  for (const [what, change] of [
    ['a new commit', (repos) => commit(repos.wt, 'src/later.txt', 'not seen\n')],
    ['content inside a merge commit', (repos) => ownMerge(repos, 'second.txt')]
  ]) {
    test(`a retry that adds ${what} is refused with no gate run`, async (t) => {
      const { f, gate, start } = await retriedAfterRed(t, change);
      assert.equal(f.head(), start);
      assert.equal(gate.runs.length, 1, 'the unapproved tip cost no gate run');
      assert.match(rows(f, 'approved-merge-exception').at(-1).reason, /differs from the commits Lime approved/);
    });
  }
});

// ---- The order of the checks: an unapproved tip, then a conflict, then a file in the way ----

test('an unapproved tip that also conflicts is refused as unapproved', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const gate = gateOn(f, repos);
  commit(repos.wt, 'src/later.txt', 'not seen\n');
  conflictWith(repos);
  await approve(f);
  assert.equal(rows(f, 'approved-merge-rebase').length, 0);
  assert.match(rows(f, 'approved-merge-exception').at(-1).reason, /does not cover/);
  assert.equal(gate.runs.length, 0);
});

test('a conflict is reported ahead of an untracked file in the way', async (t) => {
  const repos = branchWithMerge(t, { before: (r) => commit(r.wt, 'src/second.txt', 'second\n') });
  const f = await floor(t, repos);
  const gate = gateOn(f, repos);
  conflictWith(repos);
  put(repos.repo, 'src/second.txt', 'untracked\n');
  await approve(f);
  assert.match(rows(f, 'approved-merge-rebase').at(-1)?.why ?? '', /src\/feature\.txt/);
  assert.equal(gate.runs.length, 0);
});

test('an untracked file in the way keeps the approval, before any gate run', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const gate = gateOn(f, repos);
  const start = moveTarget(repos);
  put(repos.repo, 'src/feature.txt', 'untracked\n');
  await approve(f);
  assert.equal(f.head(), start);
  assert.equal(gate.runs.length, 0);
  assert.equal(f.get().approveAction?.infraHold?.cause, 'target-repo');
  assert.match(f.get().approveAction.infraHold.reason, /src\/feature\.txt/);
});

// ---- The callers ----

test('a caller that passes no gate lookup, or no check that the approval stands, is refused', async (t) => {
  const repos = branchWithMerge(t);
  const start = moveTarget(repos);
  const action = actionFor(repos);
  for (const [missing, landing] of [[/gate/i, undefined], [/gate/i, { stands: () => true }], [/approval/i, { gateFor: () => null }]]) {
    const out = attemptApprovedMerge(action, undefined, undefined, [], undefined, landing);
    assert.equal(out.kind, 'exception');
    assert.match(out.reason, missing);
  }
  assert.equal(git('-C', repos.repo, 'rev-parse', 'HEAD'), start);
});

test('a passed review whose branch holds a merge commit lands through the project gate too', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos, { action: null, card: { reviewPassed: passedAt(repos, tipOf(repos)) } });
  const gate = gateOn(f, repos);
  const start = moveTarget(repos);
  await f.workerDone(`c done: branch ${BRANCH}.\n# tests 1\n# pass 1\n# fail 0`);
  await f.idle();
  assert.equal(gate.runs.length, 1);
  assertLanded(f, repos, start);
});

test('a hold left by a moved target is cleared when its retry ends red or conflicted', async (t) => {
  for (const second of ['red', 'conflict']) {
    const repos = branchWithMerge(t);
    const f = await floor(t, repos);
    const gate = gateOn(f, repos, { verdict: () => { throw new Error('the gate host went away'); } });
    moveTarget(repos);
    await approve(f);
    assert.equal(f.get().approveAction?.infraHold?.cause, 'test-run', second);
    gate.verdict = () => RED;
    if (second === 'conflict') conflictWith(repos);
    await retryHeld(f);
    assert.equal(gate.runs.length, second === 'red' ? 2 : 1, second);
    assert.ok(f.get().approveAction?.pendingRebase, second);
    assert.equal(f.get().approveAction.infraHold, undefined, `${second}: the scan has nothing left to retry`);
  }
});
