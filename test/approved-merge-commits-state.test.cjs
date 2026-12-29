'use strict';

// Card 537, what the card and the process keep across tries: a fresh ask after a red run, a busy repo and a Camp restart.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, BRANCH, Q, TARGET, commit, floor, git, limeApprovalFor } = require('../test-support/approved-merge-fixture.cjs');
const { reviewerOf, restart, startupSweeps } = require('../test-support/approved-merge-resume-fixture.cjs');
const { cleanMerge } = require('../test-support/own-merge-fixture.cjs');
const { GREEN, RED, Q2, approveReplyLine, branchWithMerge, moveTarget, gateOn, approve, retryHeld, resume, everyPass, rebaseDone, rework, actionFor, approveAgain, assertLanded, rows, tipOf, headOf, describe, decline } = require('../test-support/approved-merge-commits-fixture.cjs');

/** The gate was red on the approved head, so the card holds an owed rebase; the worker then committed a fix. */
async function redThenFixed(t, between = () => {}) {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const gate = gateOn(f, repos, { verdict: () => RED });
  const start = moveTarget(repos);
  await approve(f);
  assert.equal(gate.runs.length, 1);
  assert.ok(f.get().approveAction?.pendingRebase, 'the rebase is owed');
  between(f);
  commit(repos.wt, 'src/fix.txt', 'fixed\n');
  gate.verdict = () => GREEN;
  return { repos, f, gate, start };
}
const newestAsk = (f) => f.get().humanQA.at(-1);
const assertFreshAsk = (f, repos) => {
  assert.equal(f.get().approveAction?.head, tipOf(repos));
  assert.equal(f.get().approveAction.pendingRebase, undefined, 'the new head is not compared with the old commits');
};

test('red run, Boss rework, new head approved: the new head lands and is never compared with the old ids', async (t) => {
  const { repos, f, start } = await redThenFixed(t, rework);
  assert.equal(f.get().approveAction, undefined, 'the rework ended the ask');
  approveAgain(f, repos);
  await resume(f);
  assertLanded(f, repos, start);
});

describe("red run, no rework, the holder adds a fixing commit and asks again, once posted at once and once as a held ask released after review: the stored approveAction has no pendingRebase and the new head lands on Lime's yes", () => {
  test('red run, no rework, the fixed head asked about again: the new ask owes no rebase and lands on the yes', async (t) => {
    const { repos, f, start } = await redThenFixed(t);
    const { q, askedAt, tokensAtAsk, ...action } = actionFor(repos);
    fs.writeFileSync(path.join(f.home, 'hive', 'agents', 'god-1', 'outbox', 'ask-2.json'), JSON.stringify({
      to: 'harness', act: 'task-patch', body: { id: 'c', humanQAAppend: { q: `${Q2}\n\n${approveReplyLine(action)}` }, approveAction: action }
    }));
    await f.hive.routeSettled();
    assertFreshAsk(f, repos);
    await approve(f, newestAsk(f).q);
    assertLanded(f, repos, start);
  });

  test('red run, no rework, the new ask held for its review and then released: it owes no rebase and lands on the yes', async (t) => {
    const { repos, f, start } = await redThenFixed(t);
    const action = actionFor(repos);
    // Released only once no worker holds the card, as after its done.
    f.hive.patchTask('c', { assignee: '', status: 'blocked', heldAsk: { entry: { q: Q2, askedAt: action.askedAt, askedBy: 'god-1' }, action, since: action.askedAt } });
    f.hive.setMergeReviewer({ ...reviewerOf(), reviewStatus: () => ({ state: 'clean' }) });
    await f.hive.driveHeldAsk('c');
    assertFreshAsk(f, repos);
    await approve(f, newestAsk(f).q);
    assertLanded(f, repos, start);
  });
});

// ---- Behind another card's run ----

const BEHIND = {
  'left alone': [() => {}, true],
  reworked: [rework, false],
  closed: [(f) => f.hive.patchTask('c', { status: 'done' }), false],
  held: [(f) => f.hive.patchTask('c', { bossTriage: { at: new Date().toISOString(), reason: 'the Boss rules on the scope' } }), false]
};
describe('recorded approval on a busy repo lands after the run settles; the same card reworked, closed or held meanwhile does not', () => {
  for (const [what, [change, lands]] of Object.entries(BEHIND)) {
    test(`an approval behind a busy repo, its card ${what} meanwhile: ${lands ? 'lands once the repo is free' : 'does not land'}`, async (t) => {
      const repos = branchWithMerge(t);
      const f = await floor(t, repos);
      const gate = gateOn(f, repos);
      const start = moveTarget(repos);
      const action = f.get().approveAction;
      const at = new Date().toISOString();
      f.hive.patchTask('c', { limeApproval: limeApprovalFor(action, at, 'same'), humanQA: [{ ...f.get().humanQA[0], a: 'good', answeredAt: at }] });
      f.hive.approvedRuns.set(repos.repo, { cardId: 'other', settled: Promise.resolve() });
      f.hive.resumeApprovedMerges();
      assert.equal(gate.runs.length, 0, 'the repo is busy');
      change(f);
      f.hive.approvedRuns.delete(repos.repo);
      await resume(f);
      assert.equal(gate.runs.length, lands ? 1 : 0);
      if (lands) assertLanded(f, repos, start);
      else assert.equal(f.head(), start);
    });
  }
});

test('card closed with infraHold set: scan and resume start no run, target unchanged', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const gate = gateOn(f, repos, { verdict: () => { throw new Error('the gate host went away'); } });
  const start = moveTarget(repos);
  await approve(f);
  assert.ok(f.get().approveAction?.infraHold);
  f.hive.patchTask('c', { status: 'done' });
  gate.verdict = () => GREEN;
  await everyPass(f);
  assert.equal(gate.runs.length, 1);
  assert.equal(f.head(), start);
});

describe('rework, decline and reassign each followed by a scan and a resume pass: no gate run', () => {
  for (const [what, change] of Object.entries({ rework, decline, reassign: (f) => f.hive.patchTask('c', { assignee: 'w2' }) })) {
    test(`${what} on an approval kept for a retry`, async (t) => {
      const repos = branchWithMerge(t);
      const f = await floor(t, repos);
      const gate = gateOn(f, repos, { verdict: () => { throw new Error('the gate host went away'); } });
      const start = moveTarget(repos);
      await approve(f);
      assert.ok(f.get().approveAction?.infraHold, 'a retry is due');
      gate.verdict = () => GREEN;
      change(f);
      await everyPass(f);
      assert.equal(gate.runs.length, 1);
      assert.equal(f.head(), start);
    });
  }
});

// ---- A Camp restart ----

/** A gate run that stays open until `end()`, as one a restart cuts off. */
function openRun() {
  let end;
  const ended = new Promise((resolve) => { end = () => resolve(GREEN); });
  return { verdict: () => ended, end };
}
/** Starts the next pass with a gate that never answers, restarts Camp over it, and gives the new process a green gate. */
async function restartMidRun(f, repos, start) {
  const open = openRun();
  const old = gateOn(f, repos, open);
  await start();
  assert.ok(f.hive.approvedRuns.size, 'the run is in flight');
  const g = await restart(f, repos);
  const gate = gateOn(g, repos);
  await startupSweeps(g);
  return { g, gate, old, open };
}
/** The cut run belongs to a process that is gone; ending it here shows it also moves nothing. */
async function endCutRun(f, open, landed) {
  open.end();
  await f.idle();
  assert.equal(f.head(), landed);
}

test('new hive on the same root mid-gate: one new run, then it lands; covered by the mid-run restart test: a queued job on the new hive starts', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  const start = moveTarget(repos);
  const { g, gate, open } = await restartMidRun(f, repos, async () => { f.answer('good'); });
  await resume(g);
  assert.equal(gate.runs.length, 1);
  assertLanded(g, repos, start);
  const landed = g.head();
  await new Promise((resolve) => {
    g.hive.queueCampSuite({ repo: repos.repo, kind: 'GT', target: TARGET, branch: BRANCH, worktree: repos.wt, candidate: landed, base: start }, () => true, resolve);
  });
  await endCutRun(f, open, landed);
});

test('new hive on the same root mid-gate: same, with a held retry in flight', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  gateOn(f, repos, { verdict: () => { throw new Error('the gate host went away'); } });
  const start = moveTarget(repos);
  await approve(f);
  const { g, gate, open } = await restartMidRun(f, repos, () => f.hive.retryInfraHolds(Date.now() + 3600e3));
  assert.equal(g.get().approveAction?.infraHold?.kind, 'tests-pending');
  await retryHeld(g);
  assert.equal(gate.runs.length, 1);
  assertLanded(g, repos, start);
  await endCutRun(f, open, g.head());
});

test('new hive on the same root mid-gate: same, after a rebase done: the commits are compared again', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  gateOn(f, repos, { verdict: () => RED });
  moveTarget(repos);
  await approve(f);
  assert.ok(f.get().approveAction?.pendingRebase);
  cleanMerge(repos, 'second.txt');
  const start = moveTarget(repos, 'third.txt');
  const { g, gate, open } = await restartMidRun(f, repos, () => f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`));
  assert.ok(g.get().approveAction?.pendingRebase?.doneAt, 'the done was stamped before the run');
  await resume(g);
  assert.equal(gate.runs.length, 1);
  assertLanded(g, repos, start);
  await endCutRun(f, open, g.head());
});

test('restart with target at L, approveAction still set: resume closes the card, pushes once, one merge mail, no gate run', async (t) => {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  moveTarget(repos);
  const action = f.get().approveAction;
  const at = new Date().toISOString();
  f.hive.patchTask('c', { limeApproval: limeApprovalFor(action, at, 'same'), humanQA: f.get().humanQA.map((e) => (e.q === Q ? { ...e, a: 'good', answeredAt: at } : e)) });
  git('-C', repos.repo, 'merge', '-q', '--no-edit', BRANCH);
  const landed = headOf(repos);
  const g = await restart(f, repos);
  const gate = gateOn(g, repos);
  await startupSweeps(g);
  await resume(g);
  assert.equal(g.bossMail().length, 1, 'the Boss hears the landing the restart cut off');
  await everyPass(g);
  assert.equal(gate.runs.length, 0);
  assert.equal(g.head(), landed);
  assert.equal(g.get().status, 'done');
  assert.equal(g.get().approveAction, undefined);
  assert.equal(repos.remoteHead(), landed, 'pushed');
  assert.equal(rows(g, 'approved-merge').length, 1);
  assert.equal(g.bossMail().length, 1, 'a later pass mails nobody again');
});
