'use strict';

// Card camp-approval-kept-while-master-busy: Lime's yes on a repo busy with another card's tests is kept, and the merge
// starts by itself when that run settles. No case here calls resumeApprovedMerges for a settle: the settle is the trigger.

const assert = require('node:assert/strict');
const { test, BRANCH, TARGET, floor, git, makeRepos } = require('../test-support/approved-merge-fixture.cjs');
const { HIGHER, restart, startupSweeps, rows, reviewerOf } = require('../test-support/approved-merge-resume-fixture.cjs');
const { branchWithMerge, moveTarget, gateOn, RED } = require('../test-support/approved-merge-commits-fixture.cjs');
const { holdRepo, headOfBranch, busyMail, approvedWhileBusy, secondCard } = require('../test-support/approved-merge-busy-fixture.cjs');

const isAncestor = (repos, sha) => git('-C', repos.repo, 'merge-base', sha, 'HEAD') === sha;

async function mergesAfter(t, end) {
  const { repos, f, run } = await approvedWhileBusy(t);
  run[end]();
  await f.idle();
  assert.equal(f.head(), headOfBranch(repos));
  assert.deepEqual(busyMail(f), []);
}
test('a first approve on a busy repo merges after the other run passes', (t) => mergesAfter(t, 'pass'));
test('a first approve on a busy repo merges after the other run goes red', (t) => mergesAfter(t, 'red'));

test('two waiting approvals merge oldest first (ledger order reversed)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const second = secondCard(f, repos);
  const run = holdRepo(f, repos);
  second.answer();
  f.answer('good');
  // Fixed stamps: two answers in one millisecond would otherwise leave the order to the ledger, which lists c first.
  for (const [id, at] of [['d', '2026-11-13T00:00:00Z'], ['c', '2026-11-13T01:00:00Z']]) {
    const card = f.hive.tasks().tasks.find((x) => x.id === id);
    f.hive.patchTask(id, { limeApproval: { ...card.limeApproval, answeredAt: at } });
  }
  run.pass();
  await f.idle();
  assert.deepEqual(rows(f, 'approved-merge-resumed').map((r) => r.id), ['d', 'c']);
  assert.ok(isAncestor(repos, second.head), 'the older approval landed');
  // c is cherry-picked onto the moved target under a new sha, so look for its file, not its head.
  assert.equal(git('-C', repos.repo, 'cat-file', '-t', 'HEAD:src/feature.txt'), 'blob', 'the newer approval landed too');
});

test('a waiting approval merges after a restart', async (t) => {
  const { repos, f } = await approvedWhileBusy(t);
  const g = await restart(f, repos, { ...reviewerOf(), reviewStatus: () => ({ state: 'clean' }) });
  await startupSweeps(g);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(g.head(), headOfBranch(repos));
});

test('a waiting approval whose card already holds a tries key still merges (key seeded with approvedMergeTries.add before the approve)', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.hive.approvedMergeTries.add(`c@${headOfBranch(repos)}`);
  const run = holdRepo(f, repos);
  f.answer('good');
  run.pass();
  await f.idle();
  assert.equal(f.head(), headOfBranch(repos));
});

async function ownRun(t) {
  const repos = branchWithMerge(t);
  const f = await floor(t, repos);
  let end;
  const gate = gateOn(f, repos, { verdict: () => new Promise((resolve) => { end = () => resolve(RED); }) });
  moveTarget(repos);
  f.answer('good');
  return { f, gate, end: () => end() };
}

test('a single approval whose run goes red is not run or mailed a second time at settle', async (t) => {
  const { f, gate, end } = await ownRun(t);
  end();
  await f.idle();
  assert.equal(gate.runs.length, 1);
  assert.equal(f.bossMail().length, 1);
});

test('approving again during its own red run is not retried', async (t) => {
  const { f, gate, end } = await ownRun(t);
  f.hive.routeHumanAnswer('c', f.get().humanQA[0].q, 'good');
  end();
  await f.idle();
  assert.equal(gate.runs.length, 1);
});

test("a passed review's run settling starts the waiting merge", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  let end;
  const done = new Promise((resolve) => { end = resolve; });
  f.hive.holdReviewPassedRun('other', { repo: repos.repo, worktree: repos.wt, branch: 'w2/other', target: TARGET, head: '0'.repeat(40) }, 'w1', done);
  f.answer('good');
  end({ kind: 'fallback', reason: 'the other run went red' });
  await f.idle();
  assert.equal(f.head(), headOfBranch(repos));
});

test("an old run settling keeps a newer run's hold and starts no second merge", async (t) => {
  const { repos, f, run, start } = await approvedWhileBusy(t);
  holdRepo(f, repos, { task: { id: 'newer', title: 'Newer', assignee: 'w1' } });
  run.pass();
  await f.hive.flushWrites();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.hive.approvedRuns.get(repos.repo)?.cardId, 'newer');
  assert.equal(f.head(), start);
});

test('a run whose settle throws still frees the repo and starts the waiter', async (t) => {
  const { repos, f, run } = await approvedWhileBusy(t);
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (row) => { if (row.kind === 'approved-merge-superseded') throw new Error('the log disk went away'); return log(row); };
  run.pass();
  await f.idle().catch(() => {});
  await f.idle();
  assert.equal(f.head(), headOfBranch(repos));
});

test('an approve on a busy repo that leaves no live record (tokens moved to higher) mails the Boss and merges nothing', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.hive.patchTask('c', { tokens: HIGHER });
  const run = holdRepo(f, repos);
  const start = f.head();
  f.answer('good');
  assert.match(f.bossMail().at(-1).body, /did not record his approval/);
  run.pass();
  await f.idle();
  assert.equal(f.head(), start);
});

test('an approve on a busy repo under a later approval hold asks the Boss for it again', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { approvalHeldAt: '2100-01-01T00:00:00Z' } });
  const run = holdRepo(f, repos);
  const start = f.head();
  f.answer('good');
  assert.match(f.bossMail().at(-1).body, /approve again/);
  run.pass();
  await f.idle();
  assert.equal(f.head(), start);
});

test('a run settling at quit starts no merge', async (t) => {
  const { f, run, start } = await approvedWhileBusy(t);
  f.hive.quitting = true;
  run.pass();
  await f.idle();
  assert.equal(f.head(), start);
});
