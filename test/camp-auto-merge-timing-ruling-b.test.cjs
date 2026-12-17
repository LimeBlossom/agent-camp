'use strict';

// Auto-merge timing ruling, part b. Floor lives in test-support/auto-merge-timing-ruling-fixture.cjs.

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

test('2c: a merge refused after a passing review holds the card and mails the Boss exactly once', async (t) => {
  const repos = makeRepos(t);
  const f = await setupFloor(t, repos, async () => {
    // The target tree gets an uncommitted edit to a path the branch touches: gate 2 refuses the merge.
    fs.mkdirSync(path.join(repos.repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repos.repo, 'src/feature.txt'), 'local edit\n');
    return { ok: true, stdout: reviewOutput([]) };
  });

  f.workerDone();
  await waitFor(() => !!f.getCard().review && f.bossMail().length > 0);
  await sleep(300);

  assert.equal(f.targetHead(), repos.base, 'nothing merged');
  assert.match(f.getCard().notes ?? '', /held for a Boss hand merge/);
  assert.equal(f.bossMail().length, 1, `exactly one Boss mail: ${JSON.stringify(f.bossMail().map((m) => [m.id, m.from, m.subject, m.digest]))}`);
  assert.match(f.bossMail()[0].body, /dirty|refused|could not be merged/i);
});

test('2b: the merge stays inside the Camp suite queue until it lands', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const g = gate();
  const f = await setupFloor(t, repos, async () => { await g.p; return { ok: true, stdout: reviewOutput([]) }; });

  f.workerDone();
  await waitFor(() => f.jobs.length > 0);
  let later = false;
  const q = f.hive.campSuiteQueue.then(() => { later = true; });
  await sleep(300);
  assert.equal(later, false, 'a later suite must wait while the review is pending');
  g.open();
  await waitFor(() => f.targetHead() === featureHead);
  await q;
  assert.equal(f.targetHead(), featureHead);
  assert.equal(later, true);
});

test('4c: a branch that keeps moving is reviewed at most 3 times, then goes to the Boss unmerged', async (t) => {
  const repos = makeRepos(t);
  let n = 0;
  const f = await setupFloor(t, repos, async () => {
    n += 1;
    commit(repos.wt, `src/more${n}.txt`, `more ${n}\n`);
    return { ok: true, stdout: reviewOutput([]) };
  });

  f.workerDone();
  await waitFor(() => f.bossMail().length > 0);
  await sleep(300);

  assert.equal(f.jobs.length, 3, 'review cap');
  assert.equal(f.targetHead(), repos.base, 'never merged an unreviewed head');
  assert.equal(f.bossMail().length, 1, 'one Boss mail');
  assert.ok(f.getCard().review);
});

test('5c: a second done while a review runs starts no second review', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const g = gate();
  const f = await setupFloor(t, repos, async () => { await g.p; return { ok: true, stdout: reviewOutput([]) }; });

  f.workerDone();
  await waitFor(() => f.jobs.length > 0);
  f.workerDone();
  await sleep(500);
  g.open();
  await waitFor(() => f.targetHead() === featureHead);
  await waitFor(() => f.bossMail().some((m) => /auto-merged/.test(m.subject)));
  await sleep(500);

  assert.equal(f.jobs.length, 1, 'one review for one branch');
  assert.equal(f.bossMail().filter((m) => /auto-merged/.test(m.subject)).length, 1, 'one merge mail');
});

test('6c: a skipped review (disabled) falls back to the plain merge and logs it', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: reviewOutput([]) }), { enabled: false });

  f.workerDone();
  await waitFor(() => f.targetHead() === featureHead);

  assert.equal(f.jobs.length, 0, 'no model run');
  assert.ok(f.logs.some((l) => l.kind === 'merge-review-skipped' && l.reason === 'disabled'));
});
