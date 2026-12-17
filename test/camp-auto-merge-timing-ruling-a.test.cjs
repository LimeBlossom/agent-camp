'use strict';

// Auto-merge timing ruling, part a. Floor lives in test-support/auto-merge-timing-ruling-fixture.cjs.

const test = require('node:test');
const {
  TARGET,
  BRANCH,
  TOKEN_REVIEW,
  GREEN_TEST,
  sleep,
  waitFor,
  git,
  commit,
  makeRepos,
  reviewOutput,
  setupFloor,
  gate,
  bossClose,
  HiveManager,
  MergeReviewer,
  filedDigest,
  rmTree, fs, path, os, spawnSync, assert, loadTs
} = require('../test-support/auto-merge-timing-ruling-fixture.cjs');

test('1b: no blocking findings merges as today and records non-blocking findings on card and scorecard as unjudged', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({
    ok: true,
    stdout: reviewOutput([{ severity: 'non-blocking', text: 'src/feature.txt:1 minor formatting nit' }])
  }));

  f.workerDone();
  // The merge lands before onMerged publishes and notes the finding, so wait for all of them.
  await waitFor(() => f.targetHead() === featureHead && f.published.length > 0 && /minor formatting nit/.test(f.getCard().notes ?? ''));

  assert.equal(f.jobs.length, 1, 'merge review must run before merge');
  assert.equal(f.targetHead(), featureHead, 'branch should merge when there are no blocking findings');
  assert.ok(f.published.some((p) => p.text.includes('minor formatting nit')), 'non-blocking finding should be published to scorecard as unjudged');
  assert.match(f.getCard().notes ?? '', /minor formatting nit/, 'non-blocking finding should land on the card');
});

test('4: blocking findings do not merge, send card back as rework (escalate:false) with fix list, and mail Boss one line', async (t) => {
  const repos = makeRepos(t);
  const f = await setupFloor(t, repos, async () => ({
    ok: true,
    stdout: reviewOutput([{ severity: 'blocking', text: 'src/feature.txt:1 crashes on null input' }])
  }));

  f.workerDone();
  await waitFor(() => {
    const c = f.getCard();
    return c.status === 'todo' && c.sendBacks === 1 && /crashes on null input/.test(c.notes ?? '') && f.bossMail().length > 0;
  });

  assert.equal(f.targetHead(), repos.base, 'target branch must NOT advance when blocking findings exist');
  // Card 2478: the send-back is a card move; nothing is mailed into the worker's session.
  assert.equal(f.workerMail().length, 0, 'the worker is not mailed');
  assert.equal(f.getCard().sendBacks, 1, 'recorded as a send-back');
  assert.ok(!f.getCard().escalation, 'rework must set escalate: false');
  assert.match(f.getCard().notes ?? '', /crashes on null input/, 'the card notes must hold the blocking finding as fix list');
  assert.ok(f.bossMail().some((m) => m.body.includes('crashes on null input') || m.subject.includes('blocking')), 'Boss must be mailed one line about the blocking finding');
});

test('4b: review error or timeout does not merge, tells Boss, and leaves card held for a Boss hand merge', async (t) => {
  const repos = makeRepos(t);
  const f = await setupFloor(t, repos, async () => ({ ok: false, stdout: 'timeout' }));

  f.workerDone();
  await waitFor(() => f.bossMail().length > 0 && !!f.getCard().review && /held for a Boss hand merge/.test(f.getCard().notes ?? ''));

  assert.equal(f.targetHead(), repos.base, 'target branch must NOT advance on failed review');
  assert.ok(f.getCard().review, 'card must be left in boss-review');
  assert.match(f.getCard().notes ?? '', /held for a Boss hand merge/, 'card notes must say it is held for a Boss hand merge');
  assert.ok(f.bossMail().length > 0, 'Boss must be told about the failed review');
});

test('6: if branch head moves during review, review runs again on the new head before merging', async (t) => {
  const repos = makeRepos(t);
  const head1 = git('-C', repos.wt, 'rev-parse', 'HEAD');
  let head2 = '';
  let call = 0;

  const f = await setupFloor(t, repos, async () => {
    call += 1;
    if (call === 1) {
      commit(repos.wt, 'src/feature2.txt', 'second commit while review in flight\n');
      head2 = git('-C', repos.wt, 'rev-parse', 'HEAD');
    }
    return { ok: true, stdout: reviewOutput([]) };
  });

  f.workerDone();
  await waitFor(() => call >= 2 && f.targetHead() === head2);

  assert.equal(call, 2, 'review must run again when branch head moves');
  assert.deepEqual(f.jobs.map((j) => j.head), [head1, head2], 'second review must inspect the new head');
  assert.equal(f.targetHead(), head2, 'target branch must merge the newly reviewed head2');
});

test('7: a finding with no severity blocks the merge (fails closed)', async (t) => {
  const repos = makeRepos(t);
  const f = await setupFloor(t, repos, async () => ({
    ok: true,
    stdout: reviewOutput([{ text: 'src/feature.txt:1 untagged real bug' }])
  }));

  f.workerDone();
  // Card 3390: the done in review is already stored todo (handed off), so wait for the send-back's note.
  await waitFor(() => /untagged real bug/.test(f.getCard().notes ?? ''));

  assert.equal(f.targetHead(), repos.base, 'an untagged finding must not merge');
  assert.match(f.getCard().notes ?? '', /untagged real bug/);
  assert.equal(f.workerMail().length, 0);
});

test('8: one done makes exactly one merge-review row and no duplicate finding ids', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({
    ok: true,
    stdout: reviewOutput([{ severity: 'non-blocking', text: 'src/feature.txt:1 nit' }])
  }));

  f.workerDone();
  // Wait for every effect of the one merge (head, published finding, review row), not a wall-clock settle.
  await waitFor(() => f.targetHead() === featureHead && f.published.length > 0 && f.logs.some((l) => l.kind === 'merge-review'));
  // The drain below relies on a private field and a fixture method; fail loudly if either is renamed or missing.
  assert.ok(f.reviewer.chain instanceof Promise, 'reviewer.chain must exist, else the drain is a no-op');
  assert.equal(typeof f.hive.routeOnce, 'function');
  // Drain the reviewer chain so a second queued review (late row, paid job, duplicate id) would already have landed.
  await f.reviewer.chain;
  f.hive.routeOnce();
  await f.reviewer.chain;

  assert.equal(f.logs.filter((l) => l.kind === 'merge-review').length, 1, 'only one review row');
  assert.equal(f.jobs.length, 1, 'only one paid review');
  const ids = f.published.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate finding ids');
});

test('9: the reviewed diff is against the merge-base when the target moved ahead', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  commit(repos.repo, 'target-only.txt', 'target moved on\n');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: reviewOutput([]) }));

  const res = await f.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });

  assert.ok(res.ok);
  assert.equal(f.jobs.length, 1, 'review ran');
  assert.ok(!f.jobs[0].changedFiles.includes('target-only.txt'), 'target-only commit must not appear in the reviewed files');
  assert.ok(!/target-only\.txt/.test(f.jobs[0].diff), 'target-only commit must not appear in the reviewed diff');
  assert.ok(f.jobs[0].changedFiles.includes('src/feature.txt'));
});
