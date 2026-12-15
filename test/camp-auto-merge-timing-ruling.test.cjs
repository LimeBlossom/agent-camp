'use strict';

// Auto-merge timing ruling (Lime's ruling B, 2026-12-05):
// autoFfMergeOnDone holds the merge until MergeReviewer returns on the branch head.
// Typed findings carry severity: blocking | non-blocking.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const TOKEN_REVIEW = 'Tokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.';
const GREEN_TEST = 'node --test test/feature.test.cjs: 1 passed, 0 failed';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The Camp suite gate runs before a Camp merge, so the fixture repo carries one passing test and the checks wait for it.
// Each wait polls a real suite child (git worktree add + node --test) that runs many times slower on a loaded host,
// and returns the moment its condition holds, so the ceiling only catches a hang.
const WAIT_FOR_CEILING_MS = 240_000;
async function waitFor(cond, ms = WAIT_FOR_CEILING_MS) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'waitFor timed out before its condition held');
}

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function makeRepos(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-auto-merge-review-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const remote = path.join(tmp, 'remote.git');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('init', '-q', '--bare', remote);
  git('-C', repo, 'remote', 'add', 'origin', remote);
  git('-C', repo, 'push', '-q', '-u', 'origin', TARGET);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  return { tmp, repo, remote, scratch, wt, base: git('-C', repo, 'rev-parse', 'HEAD') };
}

function reviewOutput(findings, cost = 0.05) {
  const lines = findings.map((f, i) => `${i + 1}. ${f.text}`).join('\n') || 'No defects found.';
  const json = '```json\n' + JSON.stringify({ findings }) + '\n```';
  return `REVIEW_BEGIN\n${lines}\n${json}\nREVIEW_END\nCREDITS_USAGE ${JSON.stringify({ route: 'agent-sdk-review', cost_usd: cost, num_turns: 3 })}\n`;
}

async function setupFloor(t, repos, runReview, { enabled = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-auto-merge-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({
    repos: { Camp: repos.repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') },
    scratchRoot: repos.scratch
  });

  const jobs = [];
  const published = [];
  const bossNotices = [];
  const logs = [];
  let stored = {};
  const reviewer = new MergeReviewer({
    repos: () => [repos.repo],
    enabled: () => enabled,
    now: () => Date.parse('2026-12-05T10:00:00Z'),
    git: (cwd, args) => git('-C', cwd, ...args),
    runReview: async (job) => {
      jobs.push(job);
      return runReview(job);
    },
    notifyBoss: (subject, body) => bossNotices.push({ subject, body }),
    postResult: () => {},
    verdicts: () => ({}),
    publishFindings: (f) => { published.push(...f); },
    log: (e) => logs.push(e),
    loadState: () => stored,
    saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); }
  });
  hive.setMergeReviewer?.(reviewer);
  hive.setMergeListener((m) => { void reviewer.onMerged(m); });

  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }], tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },  dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'feature on w1/feature', notes: '', result: ''
  }]);

  const workerDone = () => {
    fs.writeFileSync(
      path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`),
      JSON.stringify({ to: 'boss', act: 'done', subject: 'c done', body: `Branch: ${BRANCH}\n${GREEN_TEST}\n${TOKEN_REVIEW}` })
    );
    hive.routeOnce();
  };

  const getCard = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const targetHead = () => git('-C', repos.repo, 'rev-parse', 'HEAD');
  // Card 2396: what the Boss is told includes the FYI it reads as digest lines (filed in inbox/.done, not woken for).
  const bossMail = () => [...hive.inbox('god-1'), ...filedDigest(hive, 'god-1')].filter((m) => m.from !== 'w1');
  const workerMail = () => hive.inbox('w1');

  return { logs, hive, reviewer, jobs, published, bossNotices, workerDone, getCard, targetHead, bossMail, workerMail };
}

test('1b: no blocking findings merges as today and records non-blocking findings on card and scorecard as unjudged', async (t) => {
  const repos = makeRepos(t);
  const featureHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await setupFloor(t, repos, async () => ({
    ok: true,
    stdout: reviewOutput([{ severity: 'non-blocking', text: 'src/feature.txt:1 minor formatting nit' }])
  }));

  f.workerDone();
  await waitFor(() => f.targetHead() === featureHead);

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
  await waitFor(() => f.getCard().status === 'todo' && f.bossMail().length > 0);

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
  await waitFor(() => f.bossNotices.length > 0 || f.bossMail().length > 0);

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
  await waitFor(() => f.targetHead() === featureHead);
  await sleep(500);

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

const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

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


const bossClose = (f) => {
  fs.writeFileSync(
    path.join(f.hive.root(), 'agents', 'god-1', 'outbox', `close-${Date.now()}.json`),
    JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c', status: 'done', result: 'reviewed by Boss' } })
  );
  f.hive.routeOnce();
};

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
