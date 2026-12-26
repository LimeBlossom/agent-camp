'use strict';

// What an approved merge does when it is tried again, after a restart or an infra hold, and the branch moved meanwhile.
// The rule itself is in approved-merge-own-merge-content.test.cjs.

const assert = require('node:assert/strict');
const { test, floor, makeRepos } = require('../test-support/approved-merge-fixture.cjs');
const { tipOf, reviewerOf, restart, startupSweeps, approvedAndWaiting } = require('../test-support/approved-merge-resume-fixture.cjs');
const { seedHold, scan, hold } = require('../test-support/merge-infra-hold-fixture.cjs');
const { cleanMerge, ownMerge, rebase, gateRecord } = require('../test-support/own-merge-fixture.cjs');

const NOT_COVERED = /approval[^.]* does not cover/;

/** Every head is reviewed clean, so only the approval can stop a merge. */
const allClean = () => ({ ...reviewerOf(), reviewStatus: () => ({ state: 'clean' }) });

// ---- The two retries of an approved merge ----

const RETRIES = {
  'the resume after a restart': async (t, repos, change) => {
    const waiting = await approvedAndWaiting(t, repos);
    change(repos);
    const f = await restart(waiting, repos, allClean());
    await startupSweeps(f);
    const run = async () => { f.hive.resumeApprovedMerges(); await f.idle(); };
    return { f, run };
  },
  'the infra-hold retry': async (t, repos, change) => {
    const f = await floor(t, repos);
    seedHold(f, repos);
    change(repos);
    f.hive.setMergeReviewer(allClean());
    return { f, run: () => scan(f) };
  }
};

for (const [name, start] of Object.entries(RETRIES)) {
  test(`${name}: content inside a merge commit after the yes does not land, and the mail says the approval does not cover it`, async (t) => {
    const repos = makeRepos(t);
    const { f, run } = await start(t, repos, ownMerge);
    const before = f.head();
    await run();
    assert.equal(f.head(), before, 'nothing landed');
    assert.match(f.bossMail().at(-1).body, NOT_COVERED);
  });

  for (const [what, change] of [['a clean merge of the target', cleanMerge], ['a rebase with the same commits', rebase]]) {
    test(`${name}: ${what} lands on the same yes`, async (t) => {
      const repos = makeRepos(t);
      const { f, run } = await start(t, repos, change);
      const asks = f.get().humanQA.length;
      await run();
      assert.equal(f.head(), tipOf(repos));
      assert.equal(f.get().humanQA.length, asks, 'no new ask');
    });
  }

  test(`${name}: a merge Lime approved with its content still lands after a clean merge of the target`, async (t) => {
    const repos = makeRepos(t);
    ownMerge(repos, 'earlier.txt');
    const { f, run } = await start(t, repos, cleanMerge);
    // A record written before patch ids listed merges.
    const { limeApproval } = f.get();
    f.hive.patchTask('c', { limeApproval: { ...limeApproval, patchIds: limeApproval.patchIds.slice(0, 1) } });
    await run();
    assert.equal(f.head(), tipOf(repos));
  });
}

test('the infra-hold retry: a merge commit the gate recorded as its own resolution keeps the approval', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const approved = seedHold(f, repos);
  ownMerge(repos);
  f.hive.patchTask('c', { gateResolutions: [gateRecord(repos, approved)] });
  f.hive.setMergeReviewer(allClean());
  await scan(f);
  assert.equal(f.head(), tipOf(repos));
  assert.equal(hold(f), undefined);
});

// ---- The mail of a merge bounced off a busy repo ----

test('a recorded approval bounced off a busy repo lands when the run settles, and the mail says so', async (t) => {
  const repos = makeRepos(t);
  const waiting = await approvedAndWaiting(t, repos);
  const f = await restart(waiting, repos, allClean());
  const { approveAction } = f.get();
  f.hive.approvedMergeTries.add(`c@${approveAction.head}`);
  f.hive.approvedRuns.set(repos.repo, { cardId: 'other', settled: Promise.resolve() });
  f.hive.mergeApprovedCard(f.get(), approveAction, 'good');
  assert.match(f.bossMail().at(-1).body, /busy.*it merges once that run settles/);
  f.hive.approvedRuns.clear();
  f.hive.resumeApprovedMerges();
  await f.idle();
  assert.equal(f.head(), tipOf(repos));
});

test('a first approve bounced off a busy repo records nothing, and the mail asks for it again', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const before = f.head();
  f.hive.approvedRuns.set(repos.repo, { cardId: 'other', settled: Promise.resolve() });
  f.answer('good');
  assert.match(f.bossMail().at(-1).body, /busy.*approve again once that run settles/);
  f.hive.approvedRuns.clear();
  f.hive.resumeApprovedMerges();
  await f.idle();
  assert.equal(f.head(), before);
});
