'use strict';

// Card 5370, the retry driver.
const test = require('node:test');
const assert = require('node:assert/strict');
const { until } = require('../test-support/wait.cjs');
const {
  PASS_TEST_FILE, commit, makeRepos, floor, fakeReviewer, MIN, hold, tipOf, breakTarget, fixTarget, seedHold, reopen, settlingReviewer, scan
} = require('../test-support/merge-infra-hold-fixture.cjs');

// ── Retry driver ────────────────────────────────────────────────────────────

test("retry lands the merge without asking Lime: fails if tip !== head, new humanQA entry, or infraHold left", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  breakTarget(repos);
  f.answer('good');
  await f.idle();
  const asks = f.get().humanQA.length;
  fixTarget(repos);
  await scan(f, Date.now() + 6 * MIN);
  assert.equal(f.head(), tipOf(repos), 'merged on retry');
  assert.equal(f.get().humanQA.length, asks, 'no new ask');
  assert.equal(f.get().approveAction?.infraHold, undefined);
});

test("fresh Hive from the ledger retries a held merge: fails if no merge after clock passes nextAt", async (t) => {
  const repos = makeRepos(t);
  const f0 = await floor(t, repos);
  breakTarget(repos);
  f0.answer('good');
  await f0.idle();
  fixTarget(repos);
  const f = await reopen(t, f0, repos);
  await scan(f, Date.now() + 6 * MIN);
  assert.equal(f.head(), tipOf(repos));
});

test("fresh Hive retries a merge stranded in review-wait: fails if no reviewBranch call or no merge after clean review", async (t) => {
  const repos = makeRepos(t);
  const f0 = await floor(t, repos);
  seedHold(f0, repos, { kind: 'review-wait', cause: 'review-service' });
  const f = await reopen(t, f0, repos);
  const rv = settlingReviewer('clean');
  f.hive.setMergeReviewer(rv);
  await scan(f);
  await until(() => f.head() === tipOf(repos));
  await f.idle();
  assert.ok(rv.calls.length >= 1, 'the review is started again');
  assert.equal(f.head(), tipOf(repos));
});

test("retry into review-wait counts, no mail, no re-fire: fails if mails > 0 or mergeApprovedCard runs again before nextAt", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos, { attempts: 1 });
  const rv = fakeReviewer({ [tip]: { state: 'pending' } });
  f.hive.setMergeReviewer(rv);
  await f.hive.retryInfraHolds(Date.now());
  const h = hold(f);
  assert.ok(h, 'infraHold kept');
  assert.equal(h.attempts, 2);
  assert.equal(h.kind, 'review-wait');
  assert.ok(Date.parse(h.nextAt) >= Date.now() + 14 * MIN, 'nextAt by backoff (15 min after attempt 2)');
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(hold(f).attempts, 2, 'no re-fire before nextAt');
  assert.equal(f.bossMail().length, 0);
  rv.release();
});

test("retry into a held test run counts, no mail: same", async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/pass.test.cjs', PASS_TEST_FILE);
  commit(repos.repo, 'other.txt', 'moved\n');
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 1 });
  await f.hive.retryInfraHolds(Date.now());
  const h = hold(f);
  assert.ok(h, 'infraHold kept while the run is held');
  assert.equal(h.attempts, 2);
  assert.equal(h.kind, 'tests-pending');
  assert.equal(f.bossMail().length, 0);
  await f.idle();
});
