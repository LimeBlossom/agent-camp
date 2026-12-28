'use strict';

// Shared floor of the scratch-reclaim tests (split from test/scratch-reclaim.test.cjs so
// each file stays far inside the gate's 120s per-file cap under load).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { indexSource } = require('./main-source.cjs');

const { scanLeftovers, findProjects, defaultBranch, LEFTOVER_IDLE_DAYS, SAFE_QUIET_MS } = loadTs('src/main/leftovers.ts');
const { worktreeIsGcSafe } = loadTs('src/main/git.ts');
const {
  reclaimUnityCaches, runReclaim, runScratchHolding, formatReclaim, vaultCitedScratchPaths, isProtected, realReclaimDeps,
  HOLD_IDLE_DAYS, PURGE_HELD_DAYS, HOLDING_DIR, SCRATCH_SCAN_DEPTH
} = loadTs('src/main/scratchReclaim.ts');

const DAY = 86_400_000;
const AGENT = 'w1-abc123';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=master', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function put(dir, rel, value = 'bytes\n') {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), value);
}
function commit(cwd, rel, value) {
  put(cwd, rel, value ?? rel);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-qm', rel);
  return git(cwd, 'rev-parse', 'HEAD');
}
/** Back-date every file and folder under `p` (and `p` itself), and a worktree's index. */
function age(p, days) {
  const when = new Date(Date.now() - days * DAY);
  const walk = (q) => {
    const st = fs.lstatSync(q);
    if (st.isDirectory()) for (const n of fs.readdirSync(q)) walk(path.join(q, n));
    if (!st.isSymbolicLink()) fs.utimesSync(q, when, when);
  };
  walk(p);
}
function ageWorktree(wt, days) {
  const gitDir = git(wt, 'rev-parse', '--absolute-git-dir');
  const when = new Date(Date.now() - days * DAY);
  fs.utimesSync(path.join(gitDir, 'index'), when, when);
}

const deps = (now = Date.now()) => ({
  git: (cwd, args) => {
    try { return Promise.resolve(execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()); }
    catch { return Promise.resolve(null); }
  },
  sizeOf: () => Promise.resolve(2_000_000_000),
  now: () => now
});

/** A repo with a bare `origin` whose HEAD is master, the main checkout parked on another
 *  branch, and a scratch root holding one agent's folder. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-reclaim-'));
  t.after(() => rmTree(root));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'Game');
  const scratch = path.join(root, 'scratch');
  const own = path.join(scratch, AGENT);
  fs.mkdirSync(own, { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'master', remote);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  put(repo, '.gitignore', 'Library/\nTemp/\nobj/\n*.secret\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'master');
  git(repo, 'remote', 'set-head', 'origin', 'master');
  // The main checkout sits on a side branch: the default branch is not what it has checked out.
  git(repo, 'checkout', '-q', '-b', 'lime-side');
  const wt = (name, branch = name) => {
    const p = path.join(own, name);
    git(repo, 'worktree', 'add', '-q', '-b', branch, p, 'master');
    return p;
  };
  /** Fast-forward master to `branch` and push master. */
  const land = (branch, push = true) => {
    git(repo, 'checkout', '-q', 'master');
    git(repo, 'merge', '-q', '--ff-only', branch);
    if (push) git(repo, 'push', '-q', 'origin', 'master');
    git(repo, 'checkout', '-q', 'lime-side');
  };
  return { root, remote, repo, scratch, own, wt, land };
}


/** Run the cache step, scan, then run the reclaim step `days` after now, in the standup's order. `report` joins both steps. */
async function reclaim(f, { days = 2, dryRun = false, agents = [], tasks = [], cited = [], waits, log, hiveRoot = path.join(f.scratch, 'no-hive') } = {}) {
  const now = Date.now() + days * DAY;
  const events = [];
  const base = { scratchRoot: f.scratch, hiveRoot, agents, cited, dryRun, nowMs: now, waits, log: log ?? ((e) => events.push(e)) };
  const cache = await reclaimUnityCaches(base);
  const list = await scanLeftovers([f.repo], [], { tasks, agents }, deps(now));
  const removal = await runReclaim(list, { ...base, tasks });
  const report = { ...removal, caches: cache.caches, failed: [...cache.failed, ...removal.failed] };
  return { report, events, list };
}

/** A bare remote holding a small library repo: the upstream of the submodule. */
function libRemote(f) {
  const remote = path.join(f.root, 'lib-remote.git');
  git(f.root, 'init', '-q', '--bare', '-b', 'master', remote);
  const src = path.join(f.root, 'lib-src');
  fs.mkdirSync(src);
  git(src, 'init', '-q', '-b', 'master');
  commit(src, 'lib.txt');
  git(src, 'remote', 'add', 'origin', remote);
  git(src, 'push', '-q', 'origin', 'master');
  return remote;
}
/** Adds the library as submodule libs/sub of worktree `wt` and commits the pointer there. */
function addSub(wt, remote) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=t', '-c', 'user.email=t@t', '-C', wt, 'submodule', 'add', '-q', remote, 'libs/sub'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  git(wt, 'commit', '-qm', 'add submodule');
}

/** Leave `wt` on a detached HEAD whose commits no branch holds, so removing the folder would lose them. */
function detachUnbranched(f, wt, branch) {
  git(wt, 'checkout', '-q', '--detach');
  git(f.repo, 'branch', '-q', '-D', branch);
}

module.exports = { git, put, commit, age, ageWorktree, deps, fixture, reclaim, libRemote, addSub, detachUnbranched, DAY, AGENT };
