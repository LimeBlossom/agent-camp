'use strict';

// Auto-merge timing ruling, part c. Floor lives in test-support/auto-merge-timing-ruling-fixture.cjs.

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

test('10: Boss close while a review is in flight wins: reviewed head merges, no rework, one Boss mail', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const g = gate();
  const f = await setupFloor(t, repos, async () => {
    await g.p;
    return { ok: true, stdout: reviewOutput([{ severity: 'blocking', text: 'src/feature.txt:1 crashes' }]) };
  });
  f.workerDone();
  await waitFor(() => f.jobs.length > 0);
  bossClose(f);
  await sleep(500);
  g.open();
  await waitFor(() => f.targetHead() === featureHead);
  // The head moves in the merge child; the Boss mail is sent only when its answer reaches this process.
  await waitFor(() => f.bossMail().some((m) => /closed during merge review/.test(m.subject)));
  await sleep(300);
  assert.equal(f.workerMail().filter((m) => m.rework === 'c').length, 0, 'no rework on a card the Boss closed');
  assert.equal(f.bossMail().filter((m) => /closed during merge review/.test(m.subject)).length, 1, 'exactly one Boss mail about it');
});

test('11: Boss close with an idle reviewer merges the dry-run head', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: reviewOutput([]) }));
  bossClose(f);
  await waitFor(() => f.targetHead() === featureHead);
});

test('12: a throw while holding for the Boss does not break later Camp suites', async (t) => {
  const repos = makeRepos(t);
  const f = await setupFloor(t, repos, async () => ({ ok: false, stdout: 'timeout' }));
  f.hive.send = () => { throw new Error('mail down'); };
  f.workerDone();
  await waitFor(() => f.jobs.length > 0);
  await sleep(400);
  let later = false;
  await f.hive.campSuiteQueue.then(() => { later = true; });
  assert.equal(later, true, 'queue chain still resolves');
});

test('13: an empty diff skips the paid review', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.repo, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: '' }));
  const res = await f.reviewer.reviewBranch({ repo: repos.repo, branch: TARGET, head, base: TARGET });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(f.jobs.length, 0, 'no paid run');
});

test('14: malformed findings JSON fails closed (blocks)', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'REVIEW_BEGIN\nlooks fine\n```json\n{"findings": [oops\n```\nREVIEW_END\n' }));
  const res = await f.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(res.blocking.length, 1);
});

test('15: numbered prose with no json block is a reviewer error, never findings (5822)', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'REVIEW_BEGIN\n1. **Tests:** done. Covered.\n2. **Code:** done.\nVerdict: bad\nREVIEW_END\n' }));
  const res = await f.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(res.ok, false);
  assert.equal(res.blocking.length, 0);
  assert.equal(res.findings.length, 0);
});

test('16: an empty findings block beside numbered prose is authoritative: no findings (5822)', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'REVIEW_BEGIN\n1. **Tests:** done.\n```json\n{"findings":[]}\n```\nREVIEW_END\n' }));
  const res = await f.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(res.blocking.length, 0);
});

test('16b: a lone "No defects found" numbered item is not a finding', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  for (const body of ['1. No defects found. The Victim = null path is guarded.\n```json\n{"findings":[]}\n```', '1. No defects found. Guarded.\n```json\n{"findings":[]}\n```']) {
    const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'REVIEW_BEGIN\n' + body + '\nREVIEW_END\n' }));
    const res = await f.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
    assert.equal(res.ok, true);
    assert.equal(res.findings.length, 0);
    assert.equal(res.blocking.length, 0);
  }
});

test('16c: structured findings are authoritative, empty or not', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const empty = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'REVIEW_FINDINGS {"findings":[]}\nREVIEW_BEGIN\n1. Something that reads like a finding\nREVIEW_END\n' }));
  const none = await empty.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(none.ok, true);
  assert.equal(none.findings.length, 0);
  const real = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'REVIEW_FINDINGS {"findings":[{"severity":"blocking","text":"src/feature.txt:1 real bug"},{"severity":"non-blocking","text":"typo"}]}\nREVIEW_BEGIN\nNo defects found.\nREVIEW_END\n' }));
  const res = await real.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(res.blocking.length, 1);
  assert.equal(res.nonBlocking.length, 1);
  assert.match(res.blocking[0].text, /real bug/);
});

test('17b: harnessFfMerge refuses a head that moved after the review (expectedHead)', async (t) => {
  const repos = makeRepos(t);
  const reviewed = git('-C', repos.wt, 'rev-parse', 'HEAD');
  commit(repos.wt, 'src/late.txt', 'late\n');
  const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
  const msg = { from: 'w1', to: 'boss', act: 'done', subject: 'c done', body: `Branch: ${BRANCH}\n${GREEN_TEST}\n${TOKEN_REVIEW}` };
  const card = { id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [], brief: 'feature on w1/feature', notes: '', result: '' };
  const res = handleHarnessFfMerge('w1', msg, [card], { repos: { Camp: repos.repo, GT: '/nope', HoHo: '/nope' }, scratchRoot: repos.scratch }, [{ id: 'w1', name: 'Worker' }], false, undefined, false, reviewed);
  assert.ok(!res || res.ok === false, 'must not merge a moved head');
  assert.equal(git('-C', repos.repo, 'rev-parse', 'HEAD'), repos.base);
});

test('18: a non-Camp repo has no suite queue and still merges after review', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: reviewOutput([]) }));
  f.hive.setFfMergeDeps({ repos: { Camp: path.join(repos.tmp, 'no-camp'), GT: path.join(repos.tmp, 'no-gt'), HoHo: repos.repo }, scratchRoot: repos.scratch });
  // Card 3987: a GT merge now queues Camp's suite, so the non-Camp repo here is HoHo (worker test-line gate, target main).
  git('-C', repos.repo, 'checkout', '-q', '-b', 'main');
  f.hive.writeTasks([{ ...f.getCard(), project: 'HoHo' }]);
  const before = f.hive.campSuiteQueue;
  f.workerDone();
  await waitFor(() => f.targetHead() === featureHead);
  assert.equal(f.hive.campSuiteQueue, before, 'no Camp suite queued');
});

test('17: a review with no verdict carries infra, a real verdict and a skip do not', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const dead = await setupFloor(t, repos, async () => ({ ok: false, stdout: 'timeout' }));
  const failed = await dead.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(failed.ok, false);
  assert.equal(failed.infra, true);
  const live = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'REVIEW_BEGIN\n1. No defects found. Guarded.\n```json\n{"findings":[]}\n```\nREVIEW_END\n' }));
  const passed = await live.reviewer.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(passed.ok, true);
  assert.equal(passed.infra, undefined);
});

test('17c: a local git diff failure is a failed review, not an infra outage', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: true, stdout: 'unused' }));
  const broken = new MergeReviewer({
    repos: () => [repos.repo], enabled: () => true, now: () => 0,
    git: () => { throw new Error('git broke'); },
    runReview: async () => ({ ok: true, stdout: 'unused' }),
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => ({}), saveState: () => {}
  });
  const r = await broken.reviewBranch({ repo: repos.repo, branch: BRANCH, head, base: TARGET });
  assert.equal(r.ok, false);
  assert.equal(r.infra, undefined, 'a git failure must not be reported as a review-service outage');
  assert.equal(f.jobs.length, 0);
});

test('17d: an infra review result holds for the Boss with the unavailable subject and leaves the target alone', async (t) => {
  const repos = makeRepos(t);
  const f = await setupFloor(t, repos, async () => ({ ok: false, stdout: 'timeout' }));
  f.workerDone();
  await waitFor(() => f.bossMail().length > 0);
  assert.equal(f.targetHead(), repos.base, 'target branch must NOT advance');
  assert.ok(f.bossMail().some((m) => /merge review unavailable; held, not failed/.test(m.subject ?? '')), 'Boss subject says held, not failed');
  assert.ok(!f.bossMail().some((m) => /merge review failed; not merged/.test(m.subject ?? '')));
  assert.notEqual(f.getCard().status, 'done');
});

test('17e: an infra review result with a review card waiting opens the card with the unavailable note', async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({ ok: false, stdout: 'timeout' }));
  await f.hive.ensureAgent({ id: 'rv', name: 'Rev', provider: 'claude', cwd: path.dirname(repos.scratch), role: 'Code Reviewer' });
  f.hive.patchTask('c', { review: { by: 'rv', requestedAt: new Date().toISOString() } });
  await f.hive.runPreMergeReviewAndFinish('w1', 'god-1', { subject: 'c done', body: '' }, { repo: repos.repo, branch: BRANCH, head, target: TARGET, testLine: '', cardId: 'c' }, f.hive.tasks().tasks, [], false);
  const cards = f.hive.tasks().tasks;
  const rc = cards.find((x) => x.reviewOf?.card === 'c');  assert.ok(rc, 'a review card opened');
  assert.match(JSON.stringify(rc), /review service unavailable/);
  assert.equal(f.targetHead(), repos.base);
});
