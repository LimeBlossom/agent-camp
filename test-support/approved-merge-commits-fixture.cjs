'use strict';

// Card 537: an approved branch that holds a merge commit, on a target that moved past it, and a stand-in for the project
// gate. The design is docs/design/537-approved-merge-with-merge-commits.md.

const assert = require('node:assert/strict');
// Groups cases under one design row; the cases themselves still come from the fixture's capped test().
const { describe } = require('node:test');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { Q, BRANCH, TARGET, commit, git, limeApprovalFor, makeRepos } = require('./approved-merge-fixture.cjs');
const { headOf, cleanMerge } = require('./own-merge-fixture.cjs');
const { tipOf, rows } = require('./approved-merge-resume-fixture.cjs');

const { approveReplyLine } = loadTs('src/main/approvedMerge.ts');
const GREEN = { ok: true, line: 'WWR gate: Core fast 1 passed' };
const RED = { ok: false, reason: 'WWR gate: 1 test failed', failing: ['Core.Tests.Feature'] };
const HOUR = 3600e3;
const Q2 = '**Merge the feature now?**\n\nIt was fixed since.';

/** A worker branch that merged the target in to stay current. `testFile` is its scoped test; `before` runs ahead of the merge. */
function branchWithMerge(t, { testFile, before } = {}) {
  const repos = makeRepos(t);
  before?.(repos);
  if (testFile) commit(repos.wt, 'test/feature.test.cjs', testFile);
  cleanMerge(repos);
  return repos;
}
/** Another card lands on the target; returns the new target head. */
const moveTarget = (repos, file = 'other.txt', text = 'someone else merged first\n') => { commit(repos.repo, file, text); return headOf(repos); };
/** The head a clean merge of `start` and `tip` must have: exactly these two parents, in this order. */
const parentsOf = (repos, sha) => git('-C', repos.repo, 'rev-list', '--parents', '-n', '1', sha).split(' ').slice(1);
const worktrees = (repos) => git('-C', repos.repo, 'worktree', 'list').split('\n').length;

/** Makes the repo the WWR one, whose gate only records its plans. `verdict(plan, n)` is what run n does and returns. */
function gateOn(f, repos, { verdict = () => GREEN, deps = {} } = {}) {
  const gate = { runs: [], verdict };
  f.hive.setFfMergeDeps({ repos: { GT: repos.repo, Camp: path.join(f.home, 'no-camp'), HoHo: path.join(f.home, 'no-hoho') }, scratchRoot: repos.scratch, ...deps });
  f.hive.gtSuiteRunner = async (plan) => { gate.runs.push(plan); return gate.verdict(plan, gate.runs.length); };
  f.hive.campSuiteRunner = async () => { throw new Error('the Camp suite must not run for a WWR merge'); };
  return gate;
}

const approve = async (f, q) => { const out = f.answer('good', q); await f.idle(); return out; };
/** The infra scan, late enough that the first retry is due. */
const retryHeld = async (f) => { await f.hive.retryInfraHolds(Date.now() + HOUR); await f.idle(); };
const resume = async (f) => { f.hive.resumeApprovedMerges(); await f.idle(); };
const everyPass = async (f) => { await retryHeld(f); await resume(f); };
const rebaseDone = async (f) => { await f.workerDone(`c rebased: branch ${BRANCH}. tests: 5/5 pass`); await f.idle(); };
const rework = (f) => {
  const out = f.hive.applyRework('god-1', { id: 'r', from: 'god-1', to: 'w1', act: 'request', subject: 'redo', body: 'wrong approach', rework: 'c', escalate: false, timestamp: new Date().toISOString() });
  assert.ok(out.ok, out.reason);
};
const decline = (f) => {
  f.hive.patchTask('c', { humanQA: f.get().humanQA.map((e) => (e.q === Q ? { ...e, a: 'No, change the wording first', answeredAt: new Date().toISOString() } : e)) });
  f.hive.routeHumanAnswer('c', Q, 'No, change the wording first');
};
const actionFor = (repos, q = Q2) => ({ type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: tipOf(repos), q, askedAt: new Date().toISOString(), tokensAtAsk: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' } });
/** The branch tip asked about again and approved, written as the ledger holds it once both are recorded. */
function approveAgain(f, repos) {
  const action = actionFor(repos);
  const at = new Date().toISOString();
  const card = f.get();
  f.hive.patchTask('c', { approveAction: action, limeApproval: limeApprovalFor(action, at, 'same'), humanQA: [...card.humanQA, { q: Q2, askedAt: action.askedAt, a: 'good', answeredAt: at }] });
  return action;
}

function assertLanded(f, repos, start, tip = tipOf(repos)) {
  assert.deepEqual(parentsOf(repos, f.head()), [start, tip], 'the target is the merge of its old head and the approved tip');
  assert.equal(f.get().status, 'done');
  assert.equal(f.get().approveAction, undefined);
}
function assertKept(f, cause) {
  assert.notEqual(f.get().status, 'done');
  assert.equal(f.get().approveAction?.infraHold?.cause, cause, 'the approval is kept for a retry');
  assert.equal(f.hive.inbox('w1').length, 0, 'the worker is not mailed');
}

module.exports = {
  GREEN, RED, HOUR, Q2, approveReplyLine, branchWithMerge, moveTarget, parentsOf, worktrees, gateOn, approve, retryHeld, resume, everyPass,
  rebaseDone, rework, decline, describe, actionFor, approveAgain, assertLanded, assertKept, rows, tipOf, headOf
};
