'use strict';

// Scratch reclaim tests, part a (default branch, squash-landed, pushed). Floor lives in test-support/scratch-reclaim-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { git, put, commit, age, ageWorktree, deps, fixture, reclaim, libRemote, addSub, detachUnbranched, DAY, AGENT } = require('../test-support/scratch-reclaim-fixture.cjs');
const { scanLeftovers, findProjects, defaultBranch, LEFTOVER_IDLE_DAYS, SAFE_QUIET_MS } = loadTs('src/main/leftovers.ts');
const { worktreeIsGcSafe } = loadTs('src/main/git.ts');
const {
  runReclaim, runScratchHolding, formatReclaim, vaultCitedScratchPaths, isProtected, realReclaimDeps,
  HOLD_IDLE_DAYS, PURGE_HELD_DAYS, HOLDING_DIR, SCRATCH_SCAN_DEPTH
} = loadTs('src/main/scratchReclaim.ts');

// ── 1. default branch ─────────────────────────────────────────────────────────

/** Point every remote at a path that does not exist, so any network read fails. */
function cutRemotes(repo) {
  for (const r of git(repo, 'remote').split('\n').filter(Boolean)) git(repo, 'remote', 'set-url', r, path.join(repo, '..', `gone-${r}.git`));
}

test('defaultBranch reads the recorded remote HEAD, not the branch the main checkout sits on, offline', async (t) => {
  const f = fixture(t);
  cutRemotes(f.repo);
  assert.deepEqual(await defaultBranch(deps(), f.repo), { remote: 'origin', branch: 'master' });
});

test('defaultBranch follows the main branch\'s upstream remote on a fork', async (t) => {
  const f = fixture(t);
  const fork = path.join(f.root, 'fork.git');
  git(f.root, 'init', '-q', '--bare', '-b', 'lime/local', fork);
  git(f.repo, 'remote', 'add', 'lime', fork);
  git(f.repo, 'checkout', '-q', '-b', 'lime/local', 'master');
  git(f.repo, 'push', '-q', '-u', 'lime', 'lime/local');
  cutRemotes(f.repo);
  assert.deepEqual(await defaultBranch(deps(), f.repo), { remote: 'lime', branch: 'lime/local' });
});

test('scanLeftovers judges merged against the remote default branch (master)', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  commit(done, 'b.txt');
  f.land('done');
  const list = await scanLeftovers([f.repo], [], {}, deps(Date.now() + 2 * DAY));
  const l = list.find((x) => x.path === done);
  assert.ok(l, 'merged worktree is listed');
  assert.equal(l.reason, 'merged');
  assert.equal(l.into, 'master');
});

// ── 2. squash-landed work counts as merged ────────────────────────────────────

test('worktreeIsGcSafe accepts squash-landed work even after the base moved on', async (t) => {
  const f = fixture(t);
  const sq = f.wt('squashed');
  commit(sq, 'x.txt', 'one');
  commit(sq, 'x.txt', 'two');
  git(f.repo, 'checkout', '-q', 'master');
  git(f.repo, 'merge', '-q', '--squash', 'squashed');
  git(f.repo, 'commit', '-qm', 'squash');
  commit(f.repo, 'later.txt');
  git(f.repo, 'checkout', '-q', 'lime-side');
  const runner = (args) => deps().git(sq, args);
  const safe = await worktreeIsGcSafe(sq, 'master', runner);
  assert.equal(safe.gc, true, safe.detail);

  const open = f.wt('open');
  commit(open, 'y.txt');
  assert.equal((await worktreeIsGcSafe(open, 'master', (args) => deps().git(open, args))).gc, false);
});

test('scanLeftovers lists a squash-landed worktree as merged', async (t) => {
  const f = fixture(t);
  const sq = f.wt('squashed');
  commit(sq, 'x.txt');
  git(f.repo, 'checkout', '-q', 'master');
  git(f.repo, 'merge', '-q', '--squash', 'squashed');
  git(f.repo, 'commit', '-qm', 'squash');
  commit(f.repo, 'later.txt');
  git(f.repo, 'push', '-q', 'origin', 'master');
  git(f.repo, 'checkout', '-q', 'lime-side');
  const list = await scanLeftovers([f.repo], [], {}, deps(Date.now() + 2 * DAY));
  const l = list.find((x) => x.path === sq);
  assert.equal(l?.reason, 'merged');
  assert.equal(l?.pushed, true, 'its content is on the remote default branch');
});

// ── 3. pushed means the last-fetched tracking refs hold HEAD (Boss 11-27: never fetch) ──

test('a worktree merged into local master is not pushed until master is', async (t) => {
  const f = fixture(t);
  const local = f.wt('local');
  commit(local, 'l.txt');
  f.land('local', false);
  let l = (await scanLeftovers([f.repo], [], {}, deps(Date.now() + 2 * DAY))).find((x) => x.path === local);
  assert.equal(l.reason, 'merged');
  assert.equal(l.pushed, false);
  assert.equal(l.unpushed, 1, 'one commit is not on the remote');
  git(f.repo, 'push', '-q', 'origin', 'master');
  l = (await scanLeftovers([f.repo], [], {}, deps(Date.now() + 2 * DAY))).find((x) => x.path === local);
  assert.equal(l.pushed, true);
  assert.equal(l.head, git(local, 'rev-parse', 'HEAD'));
});

test('the scan and the reclaim step never run a network git command', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  commit(done, 'b.txt');
  f.land('done');
  const idle = f.wt('idle');
  commit(idle, 'i.txt');
  detachUnbranched(f, idle, 'idle');
  ageWorktree(idle, LEFTOVER_IDLE_DAYS + 2);
  cutRemotes(f.repo);
  const now = Date.now() + LEFTOVER_IDLE_DAYS * DAY + 3 * DAY;
  const calls = [];
  const base = deps(now);
  const recording = { ...base, git: (cwd, args) => { calls.push(args.join(' ')); return base.git(cwd, args); } };
  const list = await scanLeftovers([f.repo], [], {}, recording);
  const report = await runReclaim(list, { scratchRoot: f.scratch, hiveRoot: path.join(f.scratch, 'no-hive'), agents: [], tasks: [], cited: [], dryRun: false, nowMs: now, log: () => {} }, { ...realReclaimDeps, leftover: recording });
  assert.deepEqual(calls.filter((c) => /^(fetch|ls-remote|pull|push|remote (update|show|set-head -a))\b/.test(c)), []);
  assert.deepEqual(report.removed.map((r) => r.path), [done], 'the pushed merge is still judged pushed with the remote unreachable');
  assert.deepEqual(report.archived.map((r) => r.path), [idle], 'the unpushed tree is archived into its local repo, with no network command');
});

test('a remote that was never fetched cannot prove the work is pushed, so the tree is archived locally', async (t) => {
  const f = fixture(t);
  const wt = f.wt('unfetched');
  commit(wt, 'u.txt');
  detachUnbranched(f, wt, 'unfetched');
  ageWorktree(wt, LEFTOVER_IDLE_DAYS + 2);
  // A remote with no tracking refs at all: nothing was ever fetched from it.
  for (const ref of git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/').split('\n').filter(Boolean)) git(f.repo, 'update-ref', '-d', '--no-deref', ref);
  git(f.repo, 'config', 'branch.lime-side.remote', 'origin');
  git(f.repo, 'config', 'branch.lime-side.merge', 'refs/heads/master');
  const { report } = await reclaim(f, { days: LEFTOVER_IDLE_DAYS + 3 });
  const a = report.archived.find((x) => x.path === wt);
  assert.ok(a, 'archived, then removed');
  assert.equal(a.of, f.repo);
  assert.equal(git(f.repo, 'rev-parse', a.ref), a.commit);
  assert.equal(fs.existsSync(wt), false);
});

test('a branch pushed under its own name is pushed when its tracking ref equals HEAD', async (t) => {
  const f = fixture(t);
  const pub = f.wt('pub');
  const head = commit(pub, 'p.txt');
  git(pub, 'push', '-q', 'origin', 'pub');
  ageWorktree(pub, LEFTOVER_IDLE_DAYS + 2);
  let l = (await scanLeftovers([f.repo], [], {}, deps(Date.now() + LEFTOVER_IDLE_DAYS * DAY + 3 * DAY))).find((x) => x.path === pub);
  assert.equal(l.pushed, true);
  commit(pub, 'q.txt');
  ageWorktree(pub, LEFTOVER_IDLE_DAYS + 2);
  l = (await scanLeftovers([f.repo], [], {}, deps(Date.now() + LEFTOVER_IDLE_DAYS * DAY + 3 * DAY))).find((x) => x.path === pub);
  assert.notEqual(l.head, head);
  assert.equal(l.pushed, false, 'a commit past the pushed SHA is local-only');
});

