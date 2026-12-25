'use strict';

// Shared floor for the camp-auto-merge-timing-ruling-a..c tests: a real HiveManager over a real git repo,
// with a stubbed MergeReviewer. Auto-merge timing ruling (Lime's ruling B, 2026-12-05):
// autoFfMergeOnDone holds the merge until MergeReviewer returns on the branch head.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const filedDigest = require('./boss-digest.cjs');
const rmTree = require('./rm-tree.cjs');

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
  hive.setMergeReviewListener((m) => { void reviewer.onMerged(m); });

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

const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

const bossClose = (f) => {
  fs.writeFileSync(
    path.join(f.hive.root(), 'agents', 'god-1', 'outbox', `close-${Date.now()}.json`),
    JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c', status: 'done', result: 'reviewed by Boss' } })
  );
  f.hive.routeOnce();
};

module.exports = { TARGET, BRANCH, TOKEN_REVIEW, GREEN_TEST, sleep, waitFor, git, commit, makeRepos, reviewOutput, setupFloor, gate, bossClose, HiveManager, MergeReviewer, filedDigest, rmTree, fs, path, os, spawnSync, assert, loadTs };
