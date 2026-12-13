'use strict';

// Card 5567 fixture: a Camp repo on lime/local and a worker branch in scratch/<agent>/camp-5567 with one commit.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const rmTree = require('./rm-tree.cjs');

const TARGET = 'lime/local';
const BRANCH = 'w1/task-5567';
/** A well-formed sha no repo holds: a reviewed head git has pruned. */
const PRUNED_HEAD = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** The injected runner, in defaultGit's shape (harnessFfMerge.ts). */
function gitRunner(cwd, args) {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' });
  if (r.error) throw r.error;
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function campRepo(t, { agent = 'w1' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'passed-review-5567-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'camp');
  const scratch = path.join(root, 'scratch');
  const wt = path.join(scratch, agent, 'camp-5567');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'init', '-q', '-b', TARGET);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'fix: the reviewed change');
  const head = git(wt, 'rev-parse', 'HEAD');
  const rp = { repo, worktree: wt, branch: BRANCH, target: TARGET, head };
  return {
    root, repo, scratch, wt, base, head, rp,
    /** The reviewed commit lands on `target` as a patch-equivalent copy (a rebase merge), so its sha differs. */
    land(target = TARGET) { git(repo, 'checkout', '-q', target); git(repo, 'cherry-pick', head); git(repo, 'checkout', '-q', TARGET); },
    /** The worker commits again after the review. */
    moveOn() { fs.writeFileSync(path.join(wt, 'more.txt'), 'more\n'); git(wt, 'add', 'more.txt'); git(wt, 'commit', '-qm', 'later work'); },
    deleteBranch() { git(repo, 'worktree', 'remove', '--force', wt); git(repo, 'branch', '-D', BRANCH); },
    branchAtBase(name) { git(repo, 'branch', name, base); },
    /** The branch is reset to its base after the review, leaving the reviewed head unlanded. */
    resetToBase() { git(wt, 'reset', '--hard', '-q', base); }
  };
}

module.exports = { TARGET, BRANCH, PRUNED_HEAD, git, gitRunner, campRepo };
