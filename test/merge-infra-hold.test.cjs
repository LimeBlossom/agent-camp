'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { classifyApproveAnswer, approvedTestFiles, approveLeadNote, limeApprovalFor, limeApprovalCovers, approvalNewCommitsNote } = loadTs('src/main/approvedMerge.ts');
const { isCardBlocked } = loadTs('src/shared/waitingOn.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const Q = '**Merge the feature?**\n\nIt adds the feature.';
const TOKENS_FIELD = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const TOKEN_REVIEW = loadTs('src/shared/closeFields.ts').tokensReviewText(TOKENS_FIELD);
const PASS_TEST_FILE = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('passes', () => assert.equal(1, 1));\n";
const RED_TEST = "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('no other file', () => assert.equal(fs.existsSync('other.txt'), false));\n";
const TIP = '0123456789abcdef0123456789abcdef01234567';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
/** Cherry-pick `rev` onto the repo's HEAD with a committer date an hour on, so the copy never shares the
 *  original's sha (a same-second pick does, which hid the missing patch-id check on the approve path). */
const cherryPickLater = (repo, rev) => {
  const when = new Date(Date.now() + 3600e3).toISOString();
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, 'cherry-pick', rev],
    { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: when } });
  if (r.status !== 0) throw new Error(`cherry-pick failed: ${r.stderr || r.stdout}`);
};
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (dir, rel, text) => {
  put(dir, rel, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

/** Lime's main tree on lime/local with a pushed upstream, and a worker worktree inside
 *  the worker's own scratch folder carrying one commit. */
function makeRepos(t, { worker = 'w1', campSuite = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-merge-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const remote = path.join(tmp, 'remote.git');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, worker, 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  if (campSuite) stageCampSuite(repo);
  commit(repo, 'base.txt', 'base\n');
  git('init', '-q', '--bare', remote);
  git('-C', repo, 'remote', 'add', 'origin', remote);
  git('-C', repo, 'push', '-q', '-u', 'origin', TARGET);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  const remoteHead = () => git('--git-dir', remote, 'rev-parse', TARGET);
  return { tmp, repo, remote, scratch, wt, remoteHead, base: git('-C', repo, 'rev-parse', 'HEAD') };
}

async function floor(t, repos, { action = {}, card = {}, cleanup = false, rebaseTimeoutMs, live, camp = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') } });
  if (camp) hive.setFfMergeDeps({ repos: { Camp: repos.repo } });
  hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => cleanup, ...(rebaseTimeoutMs ? { rebaseTimeoutMs } : {}) });
  const fresh = [];
  if (live) {
    hive.setLiveAgentSource(() => live);
    hive.setFreshStartHook((agentId, cardId) => { fresh.push([agentId, cardId]); });
  }
  const approveAction = action === null ? undefined
    : { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: git('-C', repos.wt, 'rev-parse', 'HEAD'), q: Q, tokensAtAsk: card.tokens ?? TOKENS_FIELD, ...action };
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-11-12T00:00:00Z', brief: 'feature built on w1/feature', notes: 'worker done\nawaiting boss merge', result: TOKEN_REVIEW, tokens: TOKENS_FIELD,
    humanQA: [{ q: Q, askedAt: '2026-11-12T00:00:00Z' }],
    ...(approveAction ? { approveAction } : {}), ...card
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const answer = (a, q = Q) => {
    hive.writeTasks(hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
      ...x, humanQA: x.humanQA.map((e) => (e.q === q && !e.a ? { ...e, a, answeredAt: new Date().toISOString() } : e))
    }));
    return hive.routeHumanAnswer('c', q, a);
  };
  const workerDone = async (body, subject = 'c rebased') => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`),
      JSON.stringify({ to: 'boss', act: 'done', subject, body }));
    await hive.routeSettled();
  };
  const head = () => git('-C', repos.repo, 'rev-parse', 'HEAD');
  const bossMail = () => hive.inbox('god-1').filter((m) => m.from !== 'w1');
  const idle = () => hive.approvedRunsIdle();
  return { hive, home, get, answer, workerDone, head, bossMail, idle, fresh };
}


// ── Card 5370: an infra merge failure keeps Lime's approval; Camp retries and tracks the cause ──
// The design table lives in the card brief (State | Path | Test). One test per row, named by the
// row's Test column. Module under test: src/main/mergeInfraHold.ts; hooks in hiveMerge.ts.

function fakeReviewer(status) {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    calls, status, release,
    reviewStatus: (_repo, head) => status[head] || { state: 'none' },
    reviewBranch: async (o) => { calls.push(o.head); await gate; return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
  };
}
const mailText = (f) => JSON.stringify(f.bossMail().map((m) => [m.subject, m.body]));

const MIN = 60e3;
const HOUR = 60 * MIN;
const mih = () => loadTs('src/main/mergeInfraHold.ts');
const hiveDir = (f) => path.join(f.home, 'hive');
const hold = (f) => f.get().approveAction?.infraHold;
const failRows = (f) => f.hive.logTail(500).filter((e) => e.kind === 'merge-infra-failure');
const dropRows = (f) => f.hive.logTail(500).filter((e) => e.kind === 'merge-infra-hold-dropped');
const workerMail = (f) => f.hive.inbox('w1');
const tipOf = (repos) => git('-C', repos.wt, 'rev-parse', 'HEAD');
/** The target repo leaves its target branch: attemptApprovedMerge's "not on the target branch" exception (cause target-repo). */
const breakTarget = (repos) => git('-C', repos.repo, 'checkout', '-q', '-b', 'side');
const fixTarget = (repos) => git('-C', repos.repo, 'checkout', '-q', TARGET);

/** A card already held by an earlier infra failure, written straight into the ledger. */
function seedHold(f, repos, h = {}, card = {}) {
  const now = Date.now();
  const answeredAt = new Date(now - 30 * MIN).toISOString();
  const tip = tipOf(repos);
  const action = f.get().approveAction;
  const limeApproval = limeApprovalFor({ ...action, head: tip }, answeredAt, 'same');
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x,
    humanQA: x.humanQA.map((e) => (e.q === Q ? { ...e, a: 'good', answeredAt } : e)),
    limeApproval,
    approveAction: { ...action, head: tip, infraHold: {
      cause: 'target-repo', kind: 'exception', reason: 'fixture', head: tip,
      firstAt: new Date(now - 10 * MIN).toISOString(), lastAt: new Date(now - 10 * MIN).toISOString(),
      attempts: 1, nextAt: new Date(now - MIN).toISOString(), ...h } },
    ...card
  }));
  return tip;
}

/** A fresh HiveManager over the same home: the restart rows. */
async function reopen(t, f, repos) {
  const hive = new HiveManager(() => f.home);
  hive.setFfMergeDeps({ repos: { GT: path.join(f.home, 'no-gt'), HoHo: path.join(f.home, 'no-hoho') } });
  hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => false });
  return { ...f, hive, get: () => hive.tasks().tasks.find((x) => x.id === 'c'), bossMail: () => hive.inbox('god-1').filter((m) => m.from !== 'w1'), idle: () => hive.approvedRunsIdle() };
}

/** A reviewer whose run settles to the given state for every head it reviews. */
function settlingReviewer(endState) {
  const status = {};
  const calls = [];
  return {
    calls, status,
    reviewStatus: (_repo, head) => status[head] || { state: 'none' },
    reviewBranch: async (o) => { calls.push(o.head); status[o.head] = { state: endState }; return { ok: endState === 'clean', head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
  };
}

const scan = async (f, at = Date.now()) => { await f.hive.retryInfraHolds(at); await f.idle(); await sleep(20); await f.idle(); };

// ── Causes ──────────────────────────────────────────────────────────────────

test("infra failure keeps the approval: fails if approveAction undefined, review set, worker or Boss mailed", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  breakTarget(repos);
  f.answer('good');
  await f.idle();
  const a = f.get().approveAction;
  assert.ok(a, 'approveAction kept');
  assert.equal(a.infraHold?.cause, 'target-repo');
  assert.equal(a.infraHold.attempts, 1);
  assert.equal(f.get().review, undefined, 'no review set');
  assert.equal(f.bossMail().length, 0, 'the Boss is not mailed');
  assert.equal(workerMail(f).length, 0, 'the worker is not mailed');
  assert.equal(failRows(f).length, 1);
  assert.equal(failRows(f)[0].cause, 'target-repo');
});

test("errno overrides the source cause: fails if rows.length !== 1 or cause !== host-limit", () => {
  const { classifyInfra } = mih();
  for (const errno of ['EMFILE', 'ENFILE', 'ENOSPC', 'ENOMEM', 'EAGAIN']) {
    assert.equal(classifyInfra('fetch', 'fatal: ' + errno + ': too many open files'), 'host-limit', errno);
  }
  assert.equal(classifyInfra('fetch', 'fatal: could not read from remote'), 'fetch');
  for (const c of ['review-service', 'target-repo', 'fetch', 'git-race', 'worktree', 'test-run']) assert.equal(classifyInfra(c, 'plain'), c);
});

test("non-infra exceptions carry no cause: fails if any cause set or approveAction kept", async (t) => {
  const repos = makeRepos(t);
  // Head moved since the ask: the pinned head is the base, not the branch tip.
  const f = await floor(t, repos, { action: { head: repos.base } });
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.equal(f.get().approveAction?.infraHold, undefined, 'no infraHold');
  assert.equal(failRows(f).length, 0, 'no typed cause row');
  assert.equal(f.get().approveAction, undefined, "today's exception path clears approveAction");
  const { classifyInfra, INFRA_CAUSES } = mih();
  assert.deepEqual([...INFRA_CAUSES].sort(), ['fetch', 'git-race', 'host-limit', 'review-service', 'target-repo', 'test-run', 'worktree']);
  assert.equal(classifyInfra(undefined, 'head moved since the ask'), undefined, 'no source tag, no cause');
});

test("no-credit review lands the merge unreviewed: fails if tip !== head or infraHold set", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = tipOf(repos);
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'unavailable' } }));
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(failRows(f).length, 0);
  mih();
});

test("failed review holds, approval kept: fails if approveAction undefined or Boss mailed", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = tipOf(repos);
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'failed' } }));
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.ok(f.get().approveAction, 'approveAction kept');
  assert.equal(hold(f)?.cause, 'review-service');
  assert.equal(f.bossMail().length, 0, 'no Boss exception mail');
});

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

test("retry waits for nextAt: fails if attempts moves", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { nextAt: new Date(Date.now() + 30 * MIN).toISOString(), attempts: 2 });
  const before = f.head();
  await scan(f);
  assert.equal(hold(f).attempts, 2);
  assert.equal(f.head(), before);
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
  await sleep(50);
  await f.idle();
  assert.ok(rv.calls.length >= 1, 'the review is started again');
  assert.equal(f.head(), tipOf(repos));
});

test("fresh Hive retries a merge stranded in a held test run: fails if no merge", async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/pass.test.cjs', PASS_TEST_FILE);
  commit(repos.repo, 'other.txt', 'moved\n');
  const f0 = await floor(t, repos);
  seedHold(f0, repos, { kind: 'tests-pending', cause: 'test-run' });
  const f = await reopen(t, f0, repos);
  await scan(f);
  assert.equal(git('-C', repos.repo, 'diff', '--quiet', tipOf(repos), 'HEAD', '--', 'src/feature.txt') , '', 'feature landed');
  assert.equal(f.get().status, 'done');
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

test("busy repo skip is not an attempt and sends no busy mail: fails if attempts moves or busy mail sent", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 2 });
  f.hive.approvedRuns.set(repos.repo, { cardId: 'other', settled: new Promise(() => {}) });
  const nextAt = hold(f).nextAt;
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(hold(f).attempts, 2);
  assert.equal(hold(f).nextAt, nextAt);
  assert.equal(f.bossMail().length, 0);
});

test("age cap fires while the repo stays busy: fails if mails !== 1 Boss exception or infraHold present after the scan", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 3, firstAt: new Date(Date.now() - 48 * HOUR - MIN).toISOString() });
  f.hive.approvedRuns.set(repos.repo, { cardId: 'other', settled: new Promise(() => {}) });
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1, 'one Boss exception');
});

test("age cap fires while the review stays unrunnable: same", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos, { attempts: 3, kind: 'review-wait', cause: 'review-service', firstAt: new Date(Date.now() - 48 * HOUR - MIN).toISOString() });
  f.hive.unrunnableReviews.set('c', { head: tip, action: f.get().approveAction, answer: 'good', at: Date.now(), running: true });
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1, 'one Boss exception');
});

test("every failure logs a typed row; retries do not count for recurrence: fails if rows !== attempts or recurrence holds the retry", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  breakTarget(repos);
  f.answer('good');
  await f.idle();
  const first = hold(f);
  await scan(f, Date.parse(first.nextAt) + 1000);
  const h = hold(f);
  assert.equal(h.attempts, 2);
  assert.equal(failRows(f).length, h.attempts, 'one row per failure');
  assert.equal(Date.parse(h.nextAt) - Date.parse(h.lastAt), 15 * MIN, 'second backoff step is 15 min');
  const file = JSON.parse(fs.readFileSync(path.join(hiveDir(f), 'merge-infra-causes.json'), 'utf8'));
  assert.equal(file['target-repo'].holds.filter((x) => x.id === 'c').length, 1, 'a retry is not a new hold');
});

test('backoff is 5, 15, 30, 60 min then 60', () => {
  const { backoffMs } = mih();
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => backoffMs(n) / MIN), [5, 15, 30, 60, 60, 60]);
});

test("red retry goes to the worker, hold cleared: fails if infraHold present or worker not mailed", async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/red.test.cjs', RED_TEST);
  commit(repos.repo, 'other.txt', 'moved\n');
  const f = await floor(t, repos);
  seedHold(f, repos);
  await scan(f);
  assert.equal(f.get().approveAction?.infraHold, undefined, 'infraHold cleared');
  // The rebase request is a card move (card 2478): the card goes back to the worker as todo with the rebase held.
  assert.ok(f.get().approveAction?.pendingRebase, 'rebase held for the worker');
  assert.equal(f.get().status, 'todo');
  assert.match(String(f.get().notes), /rebase/i, 'worker asked to rebase');
});

test("review-blocked retry clears the hold: fails if infraHold present", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos);
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'blocking', blocking: ['null deref'] } }));
  await scan(f);
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.get().status, 'todo');
});

// ── Head changes and superseded approvals (retryGate) ───────────────────────

test("covered head change retries and lands: fails if tip not merged", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  spawnSync('git', ['-C', repos.wt, 'commit', '-q', '--amend', '--no-edit'], { env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() + HOUR).toISOString() } });
  const moved = tipOf(repos);
  await scan(f);
  assert.equal(f.head(), moved, 'the re-pinned head landed');
});

test("uncovered head change drops the hold and tells the Boss once: fails if target moved, approveAction kept, no card note, or Boss mails !== 1 (a second scan sends none)", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  commit(repos.wt, 'src/more.txt', 'more\n');
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'target did not move');
  assert.equal(f.get().approveAction, undefined);
  assert.match(String(f.get().notes), /head moved|new commits/i, 'card note names why');
  assert.equal(dropRows(f).length, 1);
  assert.equal(dropRows(f)[0].why, 'head-moved');
  assert.equal(f.bossMail().length, 1);
  await scan(f);
  assert.equal(f.bossMail().length, 1, 'a second scan sends none');
});

test("declined approval drops the hold, card left where the decline put it: fails if target moved, approveAction kept, no card note, or a second mail beyond the decline handler's", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  const Q2 = '**Merge it after all?**';
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, humanQA: [...x.humanQA, { q: Q2, askedAt: new Date(Date.now() - 5 * MIN).toISOString(), a: 'no, hold off', answeredAt: new Date(Date.now() - 4 * MIN).toISOString() }]
  }));
  const mails = f.bossMail().length;
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before);
  assert.equal(f.get().approveAction, undefined);
  assert.ok(String(f.get().notes).length > 0 && /declin|supersed/i.test(String(f.get().notes)), 'card note');
  assert.equal(f.bossMail().length, mails, 'no mail beyond the decline handler');
});

test("superseded approval drops the hold, then answering the newer ask merges: fails if target moved before the answer, no card note, or tip !== head after Lime answers good", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  const Q2 = '**Merge the feature (re-asked)?**';
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, approveAction: { ...x.approveAction, q: Q2 }, humanQA: [...x.humanQA, { q: Q2, askedAt: new Date(Date.now() - 5 * MIN).toISOString() }]
  }));
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'nothing merges before the answer');
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.match(String(f.get().notes), /supersed|newer ask/i);
  f.answer('good', Q2);
  await f.idle();
  assert.equal(f.head(), tipOf(repos));
});

test("done on a held card retries on the next scan, not inline: fails if merge runs inside routing or not on next scan", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { nextAt: new Date(Date.now() + 30 * MIN).toISOString() });
  const before = f.head();
  await f.workerDone('fixed the target');
  await f.idle();
  assert.equal(f.head(), before, 'no merge inside routing');
  assert.ok(Date.parse(hold(f).nextAt) <= Date.now(), 'nextAt pulled to now');
  await scan(f);
  assert.equal(f.head(), tipOf(repos));
});

// ── Other approveAction readers and clears ──────────────────────────────────

async function clearAndScan(t, body) {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  const p = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: f.hive.tasks().tasks, now: new Date().toISOString(), body: { id: 'c', ...body } });
  assert.equal(p.ok, true, p.reason);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : { ...x, ...p.patch }));
  assert.equal(f.get().approveAction?.infraHold, undefined, 'hold dropped');
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'scan does not merge');
}
test("rework clears the hold; scan skips: fails if scan calls mergeApprovedCard", (t) => clearAndScan(t, { status: 'todo', approveAction: null, notesAppend: 'rework' }));
test("close clears the hold; scan skips: same", (t) => clearAndScan(t, { status: 'done', merge: false, tokens: TOKENS_FIELD }));
test("Boss clear drops the hold: same", (t) => clearAndScan(t, { approveAction: null }));

test("escalate and reassign keep the hold and retry: fails if infraHold dropped or no retry", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, {}, { assignee: 'w2', escalations: [{ at: new Date().toISOString(), reason: 'fixture' }] });
  assert.ok(hold(f));
  await scan(f);
  assert.equal(f.head(), tipOf(repos));
});

test("every approveAction clear drops infraHold: fails if a spread keeps infraHold", () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  const bad = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    fs.readFileSync(path.join(dir, name), 'utf8').split('\n').forEach((line, i) => {
      if (/approveAction:\s*\{\s*\.\.\./.test(line) && !/infraHold/.test(line)) bad.push(name + ':' + (i + 1));
    });
  }
  assert.deepEqual(bad, [], 'a spread of approveAction must say what happens to infraHold');
  mih();
});

// ── Cap ─────────────────────────────────────────────────────────────────────

test("attempt cap alone ends in one Boss exception: fails if infraHold present or mails !== 1", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 47 });
  breakTarget(repos);
  await scan(f);
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1);
  assert.match(mailText(f), /48/);
});

test("age cap alone ends in one Boss exception: fails if any git call or mails !== 1", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 3, firstAt: new Date(Date.now() - 48 * HOUR - MIN).toISOString() });
  const before = f.head();
  await scan(f);
  assert.equal(f.head(), before, 'no retry past the age cap');
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1);
});

test("cap mail exactly once across scans and restart: fails if mails !== 1 or any new failure row (no 49th hold)", async (t) => {
  const repos = makeRepos(t);
  const f0 = await floor(t, repos);
  seedHold(f0, repos, { attempts: 47 });
  breakTarget(repos);
  await scan(f0);
  for (let i = 0; i < 3; i++) await scan(f0, Date.now() + (i + 1) * HOUR);
  const f = await reopen(t, f0, repos);
  await scan(f, Date.now() + 5 * HOUR);
  assert.equal(f.bossMail().length, 1);
  assert.equal(failRows(f).length, 1, 'no 49th hold');
});

test("cap reached from a review-wait retry: fails if infraHold present", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 47, kind: 'review-wait', cause: 'review-service' });
  f.hive.setMergeReviewer(settlingReviewer('failed'));
  await scan(f);
  await sleep(50);
  await f.idle();
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1);
});

test('capReached: 48 attempts or 48 h from firstAt', () => {
  const { capReached } = mih();
  const now = Date.now();
  const at = (ms) => new Date(now - ms).toISOString();
  assert.equal(capReached({ attempts: 47, firstAt: at(HOUR) }, now), false);
  assert.equal(capReached({ attempts: 48, firstAt: at(HOUR) }, now), true);
  assert.equal(capReached({ attempts: 1, firstAt: at(48 * HOUR + MIN) }, now), true);
});

// ── Recurrence ──────────────────────────────────────────────────────────────

const causesDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'md-infra-causes-')); t.after(() => rmTree(d)); return d; };

test("two cards mail the Boss once with both ids: fails if mails !== 1 or an id missing", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  assert.equal(recordHold(d, 'fetch', 'a', now).mail, null);
  const m = recordHold(d, 'fetch', 'b', now + MIN).mail;
  assert.ok(m);
  assert.deepEqual([...m.ids].sort(), ['a', 'b']);
});

test("third hold does not mail: fails if mails !== 1 total", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  const mails = ['a', 'b', 'c'].map((id, i) => recordHold(d, 'fetch', id, now + i * MIN).mail).filter(Boolean);
  assert.equal(mails.length, 1);
});

test("same card twice is not recurrence: fails if any mail", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  assert.equal(recordHold(d, 'fetch', 'a', now).mail, null);
  assert.equal(recordHold(d, 'fetch', 'a', now + HOUR).mail, null);
});

test("holds outside 24 h do not mail: fails if any mail", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  recordHold(d, 'fetch', 'a', now);
  assert.equal(recordHold(d, 'fetch', 'b', now + 25 * HOUR).mail, null);
});

test("mails again after 24 h: fails if mails !== 2", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  const at = [[ 'a', 0 ], [ 'b', MIN ], [ 'c', 25 * HOUR ], [ 'd', 25 * HOUR + MIN ]];
  assert.equal(at.map(([id, dt]) => recordHold(d, 'fetch', id, now + dt).mail).filter(Boolean).length, 2);
});

test("mailedAt survives restart: fails if mails !== 1 total", (t) => {
  const d = causesDir(t);
  const now = Date.now();
  const first = mih();
  first.recordHold(d, 'git-race', 'a', now);
  assert.ok(first.recordHold(d, 'git-race', 'b', now + MIN).mail);
  assert.ok(first.readCauses(d)['git-race'].mailedAt, 'mailedAt written to the file');
  const again = loadTs('src/main/mergeInfraHold.ts');
  assert.equal(again.recordHold(d, 'git-race', 'c', now + 2 * MIN).mail, null);
});

test("old holds pruned on write: fails if file still holds them", (t) => {
  const { recordHold, readCauses } = mih();
  const d = causesDir(t);
  const now = Date.now();
  recordHold(d, 'fetch', 'old', now - 25 * HOUR);
  recordHold(d, 'fetch', 'new', now);
  assert.deepEqual(readCauses(d).fetch.holds.map((h) => h.id), ['new']);
});

test("missing or corrupt cause file: fails if throws, mails, or hold not kept", async (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  assert.doesNotThrow(() => recordHold(path.join(d, 'missing'), 'fetch', 'a', Date.now()));
  fs.writeFileSync(path.join(d, 'merge-infra-causes.json'), '{not json');
  assert.equal(recordHold(d, 'fetch', 'a', Date.now()).mail, null);
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  fs.mkdirSync(hiveDir(f), { recursive: true });
  fs.writeFileSync(path.join(hiveDir(f), 'merge-infra-causes.json'), '{not json');
  breakTarget(repos);
  f.answer('good');
  await f.idle();
  assert.ok(hold(f), 'hold kept');
  assert.equal(f.bossMail().length, 0);
});

// ── Test-run split ──────────────────────────────────────────────────────────

const { EventEmitter } = require('node:events');
const fakeSpawn = (act) => () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => c.emit('close', null); setImmediate(() => act(c)); return c; };
const runTests = (deps) => loadTs('src/main/approvedMerge.ts').runApprovedTests(os.tmpdir(), ['x.test.cjs'], deps);

test("EMFILE test spawn holds, worker not mailed: fails if needs-rebase", async () => {
  const r = await runTests({ spawn: fakeSpawn((c) => c.emit('error', Object.assign(new Error('spawn node EMFILE'), { code: 'EMFILE' }))) });
  assert.equal(r.ok, false);
  assert.equal(r.infra, 'host-limit');
});

test("spawn error holds as test-run: fails if needs-rebase or worker mailed", async () => {
  const r = await runTests({ spawn: fakeSpawn((c) => c.emit('error', Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' }))) });
  assert.equal(r.infra, 'test-run');
});

test("suiteNode throw holds as test-run: same", async () => {
  const r = await runTests({ suiteNode: () => { throw new Error('no node'); } });
  assert.equal(r.infra, 'test-run');
});

test("red tests stay the worker's: fails if infraHold set", async () => {
  const r = await runTests({ spawn: fakeSpawn((c) => c.emit('close', 1)) });
  assert.equal(r.ok, false);
  assert.equal(r.infra, undefined);
});

test("test timeout stays the worker's: fails if infraHold set", async () => {
  const r = await runTests({ timeoutMs: 10, spawn: fakeSpawn(() => {}) });
  assert.equal(r.ok, false);
  assert.equal(r.infra, undefined);
  assert.match(r.detail, /timed out/);
});

// Review send-back 1 (rowlet, d4aa31a).
test("retry into a test run that ends in an infra exception counts one attempt: fails if attempts !== 2 or two failure rows", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 1, kind: 'exception', cause: 'test-run' });
  const rows = failRows(f).length;
  const card = f.get();
  f.hive.holdApprovedRun(card, card.approveAction, 'good', Promise.resolve({ kind: 'exception', reason: 'spawn node EMFILE', infra: 'test-run' }));
  assert.equal(hold(f).kind, 'tests-pending');
  assert.equal(hold(f).attempts, 2, 'the retry counts once');
  await f.idle();
  await sleep(20);
  const h = hold(f);
  assert.ok(h, 'approval kept after the infra exception');
  assert.equal(h.kind, 'exception');
  assert.equal(h.attempts, 2, 'the settle replaces the tests-pending hold');
  assert.equal(failRows(f).length - rows, 1, 'one failure row for one retry');
  assert.ok(Date.parse(h.nextAt) >= Date.now() + 14 * MIN, 'backoff for attempt 2 (15 min)');
});

test("cap waits while this card's own test run is in flight: fails if capped, mailed or approveAction cleared before the run settles", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const old = new Date(Date.now() - 49 * HOUR).toISOString();
  seedHold(f, repos, { kind: 'tests-pending', cause: 'test-run', attempts: 48, firstAt: old });
  f.hive.approvedRuns.set(repos.repo, { cardId: 'c', settled: new Promise(() => {}) });
  await f.hive.retryInfraHolds(Date.now());
  assert.ok(f.get().approveAction, 'approval kept while the run is in flight');
  assert.ok(hold(f), 'hold kept');
  assert.equal(f.bossMail().length, 0);
  f.hive.approvedRuns.delete(repos.repo);
  await f.hive.retryInfraHolds(Date.now());
  assert.equal(f.get().approveAction, undefined, 'cap applies once the run settled');
  assert.equal(f.bossMail().length, 1);
});

test("a 'no' to an unrelated later ask keeps the hold: fails if dropped as declined or not merged", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, humanQA: [...x.humanQA, { q: 'Is the colour on the header right?', askedAt: new Date(Date.now() - 5 * MIN).toISOString(), a: 'no, the colour is fine', answeredAt: new Date(Date.now() - 4 * MIN).toISOString() }]
  }));
  await scan(f);
  assert.equal(dropRows(f).filter((r) => r.why === 'declined').length, 0, 'not dropped as declined');
  assert.equal(f.head(), tip, 'the held merge landed');
});

test("missing branch is not infra: fails if infra is set or the fetch row holds it", (t) => {
  const { attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');
  const repos = makeRepos(t);
  const r = attemptApprovedMerge({ type: 'merge', repo: repos.repo, worktree: repos.wt, branch: 'w1/gone', target: TARGET, head: tipOf(repos), q: Q });
  assert.equal(r.kind, 'exception');
  assert.match(r.reason, /w1\/gone/);
  assert.equal(r.infra, undefined, r.reason);
});

test("preflight errors are infra only for real errno codes and index.lock: fails if 'ERROR: bad input', yarn.lock or a missing branch is infra", () => {
  const { preflightIsInfra } = loadTs('src/main/approvedMerge.ts');
  for (const e of ['ERROR: bad input', 'yarn.lock changed', 'package-lock.json is stale', 'ENOENT: no such file', 'no worktree was given and branch w1/x does not exist in /r', 'repo, branch, and target are required (worktree is optional).']) assert.equal(preflightIsInfra(e), false, e);
  for (const e of ['could not make a temp folder for the branch worktree: ENOSPC: no space left on device', 'spawn git EMFILE', 'EACCES: permission denied', 'EIO: i/o error', 'EROFS: read-only file system', 'EBUSY: resource busy', 'ENOMEM', "git worktree add for w1/x failed: fatal: Unable to create '/r/.git/index.lock': File exists."]) assert.equal(preflightIsInfra(e), true, e);
});

test("a hold whose cause changes counts toward the new cause's recurrence: fails if host-limit has no row for the card or a same-cause retry adds one", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 1, kind: 'exception', cause: 'fetch' });
  const causes = () => { try { return JSON.parse(fs.readFileSync(path.join(hiveDir(f), 'merge-infra-causes.json'), 'utf8')); } catch { return {}; } };
  const before = (causes().fetch?.holds ?? []).length;
  let card = f.get();
  f.hive.holdInfraMerge(card, card.approveAction, 'good', 'host-limit', 'exception', 'spawn git EMFILE');
  assert.equal(hold(f).cause, 'host-limit');
  assert.equal((causes()['host-limit']?.holds ?? []).filter((x) => x.id === 'c').length, 1, 'the cause change is recorded');
  card = f.get();
  f.hive.holdInfraMerge(card, card.approveAction, 'good', 'host-limit', 'exception', 'spawn git EMFILE');
  assert.equal((causes()['host-limit']?.holds ?? []).filter((x) => x.id === 'c').length, 1, 'a same-cause retry is not a new hold');
  assert.equal((causes().fetch?.holds ?? []).length, before, 'the old cause is untouched');
});

test("a 'no' to a later 'landing page' ask keeps the hold: fails if dropped as declined", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, humanQA: [...x.humanQA, { q: 'Is the landing page shipping copy right?', askedAt: new Date(Date.now() - 5 * MIN).toISOString(), a: 'no, rewrite it', answeredAt: new Date(Date.now() - 4 * MIN).toISOString() }]
  }));
  await scan(f);
  assert.equal(dropRows(f).filter((r) => r.why === 'declined').length, 0, 'not dropped as declined');
  assert.equal(f.head(), tip, 'the held merge landed');
});
