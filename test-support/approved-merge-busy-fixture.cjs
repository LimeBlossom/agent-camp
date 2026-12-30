'use strict';

// A repo held by another card's test run, ended through the same settle path a real run takes.

const assert = require('node:assert/strict');
const path = require('node:path');
const { TARGET, floor, git, makeRepos } = require('./approved-merge-fixture.cjs');

const OTHER = { id: 'other', title: 'Other', assignee: 'w1' };
const NO_HEAD = '0'.repeat(40);

/** Another card's tests hold the repo until `pass()` or `red()` ends the run. */
function holdRepo(f, repos, { task = OTHER } = {}) {
  let end;
  const done = new Promise((resolve) => { end = resolve; });
  const action = { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: 'w2/other', target: TARGET, head: NO_HEAD, q: 'other' };
  f.hive.holdApprovedRun(task, action, 'good', done);
  return {
    pass: () => end({ kind: 'superseded' }),
    red: () => end({ kind: 'exception', reason: 'the other run went red' }),
    end
  };
}

const headOfBranch = (repos) => git('-C', repos.wt, 'rev-parse', 'HEAD');
/** Boss mail about card c that asks for another approve or reports a busy repo. */
const busyMail = (f) => f.bossMail().filter((m) => /busy|approve again/.test(m.body));

/** A floor whose repo another run holds, with Lime's yes given on card c meanwhile: recorded, nothing merged, no mail. */
async function approvedWhileBusy(t, opts) {
  const repos = makeRepos(t);
  const f = await floor(t, repos, opts);
  const run = holdRepo(f, repos);
  const start = f.head();
  f.answer('good');
  assert.equal(f.head(), start, 'the repo is busy');
  assert.equal(f.get().limeApproval?.head, headOfBranch(repos), 'the approval is on the card');
  assert.deepEqual(busyMail(f), [], 'the Boss hears nothing while it waits');
  return { repos, f, run, start };
}

/** A second worker branch in the same repo, on its own card `d` with its own merge ask. */
function secondCard(f, repos) {
  const wt = path.join(repos.scratch, 'w1', 'MD-second');
  git('-C', repos.repo, 'worktree', 'add', '-q', '-b', 'w1/second', wt, TARGET);
  require('node:fs').writeFileSync(path.join(wt, 'second.txt'), 'second\n');
  git('-C', wt, 'add', 'second.txt');
  git('-C', wt, 'commit', '-qm', 'second');
  const head = git('-C', wt, 'rev-parse', 'HEAD');
  const q = '**Merge the second feature?**\n\nIt adds the second feature.';
  const card = f.get();
  f.hive.writeTasks([...f.hive.tasks().tasks, {
    ...card, id: 'd', humanQA: [{ q, askedAt: '2026-11-12T00:00:00Z' }],
    approveAction: { ...card.approveAction, worktree: wt, branch: 'w1/second', head, q }
  }]);
  const answer = () => {
    f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'd' ? x : { ...x, humanQA: [{ ...x.humanQA[0], a: 'good', answeredAt: new Date().toISOString() }] }));
    f.hive.routeHumanAnswer('d', q, 'good');
  };
  return { head, q, answer };
}

module.exports = { holdRepo, headOfBranch, busyMail, approvedWhileBusy, secondCard };
