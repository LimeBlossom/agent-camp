'use strict';

require('./fixture-identity.cjs');

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { until } = require('./wait.cjs');
const { stageCampSuite } = require('./camp-merge-suite.cjs');

const { classifyApproveAnswer, APPROVE_ALLOWLIST, approvedTestFiles, limeApprovalFor, limeApprovalCovers, approvalNewCommitsNote, runApprovedTests, pruneApprovedScratch, killTestRun } = loadTs('src/main/approvedMerge.ts');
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
// node's --test-timeout bounds a whole file and every case here drives real git, so one file holds only so many.
const MAX_CASES_PER_FILE = 16;
function cappedTest(register) {
  let count = 0;
  return (...args) => {
    if (++count > MAX_CASES_PER_FILE) throw new Error(`over ${MAX_CASES_PER_FILE} cases in one approved-merge file: split it`);
    return register(...args);
  };
}
const test = cappedTest(nodeTest);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let doneSeq = 0;
// Fires the held rebase's timeout by hand: the floor arms a long timer (never reached) and the test runs its expiry itself.
const TIMER_NEVER_FIRES_MS = 3600000;
function expireHeldRebase(f) {
  const held = f.get().approveAction.pendingRebase;
  f.hive.clearRebaseTimeout(f.get().id);
  f.hive.expireApprovedRebase(f.get().id, held.requestedAt ?? held.approvedAt, TIMER_NEVER_FIRES_MS);
}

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
 *  the worker's own scratch folder carrying one commit. `name` is the repo folder, which the player-text rules match on. */
function makeRepos(t, { worker = 'w1', campSuite = false, name = 'main-repo' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-approved-merge-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, name);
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
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${++doneSeq}.json`),
      JSON.stringify({ to: 'boss', act: 'done', subject, body }));
    await hive.routeSettled();
  };
  const head = () => git('-C', repos.repo, 'rev-parse', 'HEAD');
  const bossMail = () => hive.inbox('god-1').filter((m) => m.from !== 'w1');
  // Quiet means no approved run in flight and the log writes they queued on disk, so a read after it sees the whole outcome.
  const idle = async () => {
    do { await hive.approvedRunsIdle(); await hive.flushWrites(); } while (hive.approvedRuns.size);
  };
  return { hive, home, get, answer, workerDone, head, bossMail, idle, fresh };
}

function rejectPush(repos) {
  fs.writeFileSync(path.join(repos.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "rejected by test hook" >&2\nexit 1\n', { mode: 0o755 });
}


module.exports = {
  test,
  cappedTest,
  MAX_CASES_PER_FILE,
  rejectPush,
  stageCampSuite,
  classifyApproveAnswer,
  APPROVE_ALLOWLIST,
  approvedTestFiles,
  limeApprovalFor,
  limeApprovalCovers,
  approvalNewCommitsNote,
  runApprovedTests,
  pruneApprovedScratch,
  killTestRun,
  isCardBlocked,
  askLime,
  planTaskMessage,
  HiveManager,
  TARGET,
  BRANCH,
  Q,
  TOKENS_FIELD,
  TOKEN_REVIEW,
  PASS_TEST_FILE,
  RED_TEST,
  TIP,
  sleep,
  until,
  TIMER_NEVER_FIRES_MS,
  expireHeldRebase,
  git,
  cherryPickLater,
  put,
  commit,
  makeRepos,
  floor
};
