'use strict';

// Scratch reclaim tests, part b (scheduled removal). Floor lives in test-support/scratch-reclaim-fixture.cjs.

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
  CACHE_IDLE_DAYS, HOLD_IDLE_DAYS, PURGE_HELD_DAYS, HOLDING_DIR, SCRATCH_SCAN_DEPTH
} = loadTs('src/main/scratchReclaim.ts');

// ── 4 and 6. scheduled removal ────────────────────────────────────────────────
test('runReclaim removes a merged, pushed, clean, quiet worktree and logs path, branch, SHA and size', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  const head = commit(done, 'b.txt');
  f.land('done');
  const { report, events } = await reclaim(f);
  assert.equal(fs.existsSync(done), false, 'the worktree is gone');
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/done'), head, 'the branch ref is kept');
  assert.deepEqual(report.removed.map((r) => r.path), [done]);
  const ev = events.find((e) => e.kind === 'leftover-removed');
  assert.ok(ev, 'removal is logged');
  assert.equal(ev.path, done);
  assert.equal(ev.branch, 'done');
  assert.equal(ev.head, head);
  assert.equal(typeof ev.sizeBytes, 'number');
});

test('runReclaim dry run lists what it would remove and changes nothing', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  commit(done, 'b.txt');
  f.land('done');
  const snap = () => execFileSync('find', [f.root], { encoding: 'utf8' }).split('\n').sort().join('\n');
  const before = snap();
  const { report, events } = await reclaim(f, { dryRun: true });
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.removed.map((r) => r.path), [done]);
  assert.equal(events.filter((e) => e.kind === 'leftover-removed').length, 0, 'a dry run logs no removal');
  assert.ok(fs.existsSync(done));
  assert.equal(snap().split('\n').filter((l) => !l.includes(`${path.sep}.git${path.sep}`) && !l.includes('remote.git')).join('\n'),
    before.split('\n').filter((l) => !l.includes(`${path.sep}.git${path.sep}`) && !l.includes('remote.git')).join('\n'));
});

test('runReclaim keeps a merged worktree touched within SAFE_QUIET_MS', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  commit(done, 'b.txt');
  f.land('done');
  const { report } = await reclaim(f, { days: (SAFE_QUIET_MS / DAY) / 2 });
  assert.ok(fs.existsSync(done));
  assert.equal(report.removed.length, 0);
});

test('runReclaim never acts on a live agent\'s cwd', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  commit(done, 'b.txt');
  f.land('done');
  const { report } = await reclaim(f, { agents: [{ id: 'w1', cwd: path.join(done) }] });
  assert.ok(fs.existsSync(done));
  assert.equal(report.removed.length, 0);
});

test('runReclaim keeps a tree holding ignored files that are not caches', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  commit(done, 'b.txt');
  f.land('done');
  put(done, 'notes.secret');
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(done));
  assert.equal(report.removed.length, 0);
});

test('runReclaim keeps a tree an open card names', async (t) => {
  const f = fixture(t);
  const done = f.wt('done');
  commit(done, 'b.txt');
  f.land('done');
  const { report } = await reclaim(f, { tasks: [{ id: 'c1', status: 'blocked', brief: `worktree ${done}` }] });
  assert.ok(fs.existsSync(done));
  assert.equal(report.removed.length, 0);
});

test('runReclaim never removes a worktree outside the scratch root', async (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, 'elsewhere');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'elsewhere', outside, 'master');
  commit(outside, 'e.txt');
  f.land('elsewhere');
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(outside));
  assert.equal(report.removed.length, 0);
});

test('runReclaim removes an idle worktree whose commits sit on its kept branch, and never pushes it', async (t) => {
  const f = fixture(t);
  const onBranch = f.wt('on-branch');
  const tip = commit(onBranch, 'b.txt');
  ageWorktree(onBranch, LEFTOVER_IDLE_DAYS + 2);
  const { report } = await reclaim(f, { days: LEFTOVER_IDLE_DAYS + 3 });
  assert.deepEqual(report.removed.map((r) => r.path), [onBranch]);
  assert.equal(fs.existsSync(onBranch), false);
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/on-branch'), tip, 'the branch keeps the commits');
  assert.equal(spawnSync('git', ['-C', f.remote, 'rev-parse', '--verify', '-q', 'refs/heads/on-branch']).status, 1, 'nothing was pushed');
});

test('runReclaim removes a detached idle worktree whose HEAD is on a local branch', async (t) => {
  const f = fixture(t);
  const wt = f.wt('detached-on-branch');
  const tip = commit(wt, 'c.txt');
  git(wt, 'checkout', '-q', '--detach');
  ageWorktree(wt, LEFTOVER_IDLE_DAYS + 2);
  const found = (await scanLeftovers([f.repo], [], {}, deps(Date.now() + 10 * DAY))).find((x) => x.path === wt);
  assert.equal(found && found.onLocalBranch, true, 'scan flags the local branch');
  const { report } = await reclaim(f, { days: LEFTOVER_IDLE_DAYS + 3 });
  assert.deepEqual(report.removed.map((r) => r.path), [wt]);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/detached-on-branch'), tip, 'the branch keeps the commits');
});

test('runReclaim archives detached local-only and dirty idle worktrees as local refs, then removes them', async (t) => {
  const f = fixture(t);
  const localOnly = f.wt('local-only');
  commit(localOnly, 'l.txt');
  detachUnbranched(f, localOnly, 'local-only');
  ageWorktree(localOnly, LEFTOVER_IDLE_DAYS + 2);
  const dirty = f.wt('dirty');
  commit(dirty, 'd.txt');
  f.land('dirty');
  put(dirty, 'untracked.txt');
  ageWorktree(dirty, LEFTOVER_IDLE_DAYS + 2);
  const { report } = await reclaim(f, { days: LEFTOVER_IDLE_DAYS + 3 });
  assert.equal(fs.existsSync(localOnly) || fs.existsSync(dirty), false, 'both are removed');
  assert.deepEqual(report.kept, []);
  const byPath = new Map(report.archived.map((a) => [a.path, a]));
  assert.equal(byPath.get(localOnly)?.sizeBytes, 2_000_000_000);
  assert.equal(byPath.get(localOnly)?.wip, false, 'nothing uncommitted: the archive commit is HEAD');
  assert.equal(byPath.get(dirty)?.wip, true);
  assert.match(byPath.get(localOnly).ref, new RegExp(`^refs/camp/archive/${AGENT}/local-only-`));
  const text = formatReclaim(report, null, path.dirname(f.root));
  assert.match(text, /^Archived 2 checkouts/);
  assert.match(text, /local-only.*2\.0 GB/);
  assert.match(text, /dirty.*uncommitted work captured/);
});

test('runReclaim never removes a vault-cited path, a parent of one, or anything inside one, and names it', async (t) => {
  const f = fixture(t);
  const cited = f.wt('cited');
  commit(cited, 'c.txt');
  f.land('cited');
  const parentOfCited = f.wt('parent');
  commit(parentOfCited, 'p.txt');
  f.land('parent');
  const { report } = await reclaim(f, { cited: [cited, path.join(parentOfCited, 'builds')] });
  assert.ok(fs.existsSync(cited) && fs.existsSync(parentOfCited));
  assert.equal(report.removed.length, 0);
  assert.deepEqual(report.protected.map((p) => p.path).sort(), [cited, parentOfCited].sort());
  assert.match(formatReclaim(report, null, '/nowhere'), /cited/i);
});

