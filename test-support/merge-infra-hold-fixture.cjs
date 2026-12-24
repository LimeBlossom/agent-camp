'use strict';

// Shared fixture of the test/merge-infra-hold*.test.cjs integration files. They are split so that no
// file's summed run time nears the Camp gate's --test-timeout, which node applies to a whole file.
require('./fixture-identity.cjs');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { stageCampSuite } = require('./camp-merge-suite.cjs');

const { classifyApproveAnswer, approvedTestFiles, limeApprovalFor, limeApprovalCovers, approvalNewCommitsNote } = loadTs('src/main/approvedMerge.ts');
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
  // Log and ledger writes are queued per instance: a restart sees them only once the old one has flushed.
  await f.hive.flushWrites();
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

/** One scan, run to rest. The fake reviewers settle in microtasks, so one macrotask turn lets a review retry start. */
const scan = async (f, at = Date.now()) => { await f.hive.retryInfraHolds(at); await f.idle(); await new Promise(setImmediate); await f.idle(); };

module.exports = {
  loadTs, rmTree, TARGET, BRANCH, Q, TOKENS_FIELD, TOKEN_REVIEW, PASS_TEST_FILE, RED_TEST, TIP, git, cherryPickLater, put, commit, makeRepos, floor, fakeReviewer, mailText, MIN, HOUR, mih, hiveDir, hold, failRows, dropRows, workerMail, tipOf, breakTarget, fixTarget, seedHold, reopen, settlingReviewer, scan, stageCampSuite, classifyApproveAnswer, approvedTestFiles, limeApprovalFor, limeApprovalCovers, approvalNewCommitsNote, isCardBlocked, askLime, planTaskMessage, HiveManager
};
