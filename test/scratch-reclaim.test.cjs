'use strict';

// camp-leftover-auto-removal: the standup's leftover scan learns each repo's real default
// branch and whether a worktree's work is on the remote, and a scheduled step removes
// finished agent worktrees, reclaims idle Unity caches and moves idle non-git scratch to
// a dated holding folder, never losing work.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { scanLeftovers, findProjects, defaultBranch, LEFTOVER_IDLE_DAYS, SAFE_QUIET_MS } = loadTs('src/main/leftovers.ts');
const { worktreeIsGcSafe } = loadTs('src/main/git.ts');
const {
  runReclaim, runScratchHolding, formatReclaim, vaultCitedScratchPaths, isProtected, realReclaimDeps,
  CACHE_IDLE_DAYS, HOLD_IDLE_DAYS, PURGE_HELD_DAYS, HOLDING_DIR, SCRATCH_SCAN_DEPTH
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
  const report = await runReclaim(list, { scratchRoot: f.scratch, agents: [], tasks: [], cited: [], dryRun: false, nowMs: now, log: () => {} }, { ...realReclaimDeps, leftover: recording });
  assert.deepEqual(calls.filter((c) => /^(fetch|ls-remote|pull|push|remote (update|show|set-head -a))\b/.test(c)), []);
  assert.deepEqual(report.removed.map((r) => r.path), [done], 'the pushed merge is still judged pushed with the remote unreachable');
  assert.ok(report.kept.some((k) => k.path === idle));
});

test('a remote that was never fetched leaves its trees kept and marked audit-needed', async (t) => {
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
  const k = report.kept.find((x) => x.path === wt);
  assert.ok(k, 'kept, never removed');
  assert.match(k.why.join('; '), /audit needed/);
  assert.ok(fs.existsSync(wt));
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

// ── 4 and 6. scheduled removal ────────────────────────────────────────────────

/** Scan, then run the reclaim step `days` after now. */
async function reclaim(f, { days = 2, dryRun = false, agents = [], tasks = [], cited = [], log } = {}) {
  const now = Date.now() + days * DAY;
  const list = await scanLeftovers([f.repo], [], { tasks, agents }, deps(now));
  const events = [];
  const report = await runReclaim(list, { scratchRoot: f.scratch, agents, tasks, cited, dryRun, nowMs: now, log: log ?? ((e) => events.push(e)) });
  return { report, events, list };
}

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

test('runReclaim keeps detached local-only and dirty idle worktrees and names each to its owner with its size', async (t) => {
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
  assert.ok(fs.existsSync(localOnly) && fs.existsSync(dirty), 'neither is removed');
  const byPath = new Map(report.kept.map((k) => [k.path, k]));
  assert.equal(byPath.get(localOnly)?.owner, AGENT);
  assert.equal(byPath.get(localOnly)?.sizeBytes, 2_000_000_000);
  assert.match(byPath.get(localOnly).why.join('; '), /not on origin/);
  assert.match(byPath.get(dirty)?.why.join('; ') ?? '', /uncommitted or untracked/);
  const text = formatReclaim(report, null, path.dirname(f.root));
  const first = text.split('\n')[0];
  assert.match(first, /work not on the remote/i, 'the kept list opens the section');
  assert.match(text, new RegExp(`${AGENT}.*local-only.*2\\.0 GB`));
  assert.match(text, new RegExp(`${AGENT}.*dirty.*2\\.0 GB`));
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

// ── 5. lossless Unity cache reclaim ───────────────────────────────────────────

/** Leave `wt` on a detached HEAD whose commits no branch holds, so removing the folder would lose them. */
function detachUnbranched(f, wt, branch) {
  git(wt, 'checkout', '-q', '--detach');
  git(f.repo, 'branch', '-q', '-D', branch);
}
function unityTree(f, name) {
  const p = f.wt(name);
  put(p, 'Assets/a.cs');
  put(p, 'ProjectSettings/ProjectSettings.asset', 'PlayerSettings:\n  productName: Game\n');
  git(p, 'add', 'Assets', 'ProjectSettings');
  git(p, 'commit', '-qm', 'unity');
  detachUnbranched(f, p, name);
  put(p, 'Library/big.bin', 'x'.repeat(4096));
  put(p, 'Temp/t.bin');
  put(p, 'obj/o.bin');
  return p;
}

test('runReclaim deletes Library, Temp and obj in a Unity worktree idle over CACHE_IDLE_DAYS, even with local-only commits', async (t) => {
  const f = fixture(t);
  const u = unityTree(f, 'unity-old');
  age(u, CACHE_IDLE_DAYS + 2);
  ageWorktree(u, CACHE_IDLE_DAYS + 2);
  const { report, events } = await reclaim(f, { days: CACHE_IDLE_DAYS + 3 });
  assert.ok(fs.existsSync(u), 'the worktree itself stays (it has local-only commits)');
  for (const d of ['Library', 'Temp', 'obj']) assert.equal(fs.existsSync(path.join(u, d)), false, `${d} deleted`);
  assert.ok(fs.existsSync(path.join(u, 'Assets', 'a.cs')), 'source untouched');
  assert.equal(git(u, 'status', '--porcelain'), '', 'nothing tracked changed');
  const c = report.caches.find((x) => x.path === u);
  assert.ok(c && c.freedBytes > 0, 'freed bytes reported');
  assert.ok(events.some((e) => e.kind === 'leftover-cache-reclaimed' && e.path === u && e.freedBytes > 0));
  assert.match(formatReclaim(report, null, '/nowhere'), /GB/);
});

test('runReclaim leaves Unity caches alone when the tree is recent, live, or cited, and in a dry run', async (t) => {
  const f = fixture(t);
  const fresh = unityTree(f, 'unity-fresh');
  const live = unityTree(f, 'unity-live');
  const cited = unityTree(f, 'unity-cited');
  const dry = unityTree(f, 'unity-dry');
  for (const p of [live, cited, dry]) { age(p, CACHE_IDLE_DAYS + 2); ageWorktree(p, CACHE_IDLE_DAYS + 2); }
  const now = Date.now() + (CACHE_IDLE_DAYS + 3) * DAY;
  // `fresh` keeps a Library written "now" relative to the clock.
  fs.utimesSync(path.join(fresh, 'Library'), new Date(now - DAY), new Date(now - DAY));
  ageWorktree(fresh, CACHE_IDLE_DAYS + 2);
  const agents = [{ id: 'w1', cwd: live }];
  const list = await scanLeftovers([f.repo], [], { agents }, deps(now));
  const base = { scratchRoot: f.scratch, agents, tasks: [], cited: [cited], nowMs: now, log: () => {} };
  const dryReport = await runReclaim(list, { ...base, dryRun: true });
  assert.ok(fs.existsSync(path.join(dry, 'Library')), 'a dry run deletes nothing');
  assert.ok(dryReport.caches.some((c) => c.path === dry), 'but lists it');
  const report = await runReclaim(list, { ...base, dryRun: false });
  for (const p of [fresh, live, cited]) {
    assert.ok(fs.existsSync(path.join(p, 'Library')), `${path.basename(p)} keeps Library`);
    assert.ok(!report.caches.some((c) => c.path === p));
  }
  assert.equal(fs.existsSync(path.join(dry, 'Library')), false);
});

// ── 7. non-git scratch: hold, then purge ──────────────────────────────────────

function holdFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-hold-'));
  t.after(() => rmTree(root));
  const scratch = path.join(root, 'scratch');
  const own = path.join(scratch, AGENT);
  fs.mkdirSync(own, { recursive: true });
  return { root, scratch, own };
}

test('runScratchHolding moves idle non-git scratch to a dated holding folder, then purges it after a second window', async (t) => {
  const h = holdFixture(t);
  put(h.own, 'old-clips/a.mp4');
  put(h.own, 'old-log.txt');
  put(h.own, 'recent/b.txt');
  age(path.join(h.own, 'old-clips'), HOLD_IDLE_DAYS + 1);
  age(path.join(h.own, 'old-log.txt'), HOLD_IDLE_DAYS + 1);
  const now = Date.now();
  const events = [];
  const opts = { scratchRoot: h.scratch, agentIds: [AGENT], agents: [], cited: [], dryRun: false, nowMs: now, log: (e) => events.push(e) };
  const first = await runScratchHolding(opts);
  const day = new Date(now).toISOString().slice(0, 10);
  const heldClips = path.join(h.scratch, HOLDING_DIR, day, AGENT, 'old-clips');
  assert.equal(fs.existsSync(path.join(h.own, 'old-clips')), false, 'moved out');
  assert.ok(fs.existsSync(path.join(heldClips, 'a.mp4')), 'into the dated holding folder');
  assert.ok(fs.existsSync(path.join(h.scratch, HOLDING_DIR, day, AGENT, 'old-log.txt')));
  assert.ok(fs.existsSync(path.join(h.own, 'recent', 'b.txt')), 'recent work stays');
  assert.deepEqual(first.held.map((x) => x.from).sort(), [path.join(h.own, 'old-clips'), path.join(h.own, 'old-log.txt')].sort());
  assert.equal(first.purged.length, 0, 'never moved and deleted in one step');
  assert.ok(events.some((e) => e.kind === 'scratch-held' && e.from === path.join(h.own, 'old-clips') && e.to === heldClips));

  const early = await runScratchHolding({ ...opts, nowMs: now + (PURGE_HELD_DAYS - 1) * DAY });
  assert.equal(early.purged.length, 0);
  assert.ok(fs.existsSync(heldClips), 'still held inside the second window');

  const late = await runScratchHolding({ ...opts, nowMs: now + (PURGE_HELD_DAYS + 1) * DAY });
  assert.ok(late.purged.some((x) => x.path === heldClips));
  assert.equal(fs.existsSync(heldClips), false, 'deleted after the second window');
  assert.ok(events.some((e) => e.kind === 'scratch-purged' && e.path === heldClips));
});

test('runScratchHolding never moves git work, a live cwd, an open card\'s path, a cited path or a parent of one, and a dry run moves nothing', async (t) => {
  const h = holdFixture(t);
  put(h.own, 'has-repo/inner/Repo/f.txt');
  git(path.join(h.own, 'has-repo/inner/Repo'), 'init', '-q');
  put(h.own, 'has-worktree-file/wt/.git', 'gitdir: /somewhere/.git/worktrees/wt\n');
  put(h.own, 'live/x.txt');
  put(h.own, 'cited/x.txt');
  put(h.own, 'parent/child/x.txt');
  put(h.own, 'dry/x.txt');
  put(h.own, 'carded/x.txt');
  for (const n of ['has-repo', 'has-worktree-file', 'live', 'cited', 'parent', 'dry', 'carded']) age(path.join(h.own, n), HOLD_IDLE_DAYS + 1);
  const base = {
    scratchRoot: h.scratch, agentIds: [AGENT], agents: [{ id: 'w1', cwd: path.join(h.own, 'live') }],
    tasks: [{ id: 'c1', status: 'doing', notes: `output in ${path.join(h.own, 'carded')}` }],
    cited: [path.join(h.own, 'cited'), path.join(h.own, 'parent', 'child', 'x.txt')], nowMs: Date.now(), log: () => {}
  };
  const dry = await runScratchHolding({ ...base, dryRun: true });
  assert.deepEqual(dry.held.map((x) => path.basename(x.from)), ['dry']);
  assert.ok(fs.existsSync(path.join(h.own, 'dry')), 'dry run moved nothing');
  const live = await runScratchHolding({ ...base, dryRun: false });
  assert.deepEqual(live.held.map((x) => path.basename(x.from)), ['dry']);
  for (const n of ['has-repo', 'has-worktree-file', 'live', 'cited', 'parent', 'carded']) assert.ok(fs.existsSync(path.join(h.own, n)), `${n} stays`);
  assert.deepEqual(live.protected.map((p) => path.basename(p)).sort(), ['cited', 'parent']);
});

test('runScratchHolding only touches registered agents\' folders, never the holding folder or other roots', async (t) => {
  const h = holdFixture(t);
  put(h.scratch, 'unowned-pre-hive/old/x.txt');
  put(h.scratch, 'loose.log');
  age(path.join(h.scratch, 'unowned-pre-hive'), HOLD_IDLE_DAYS + 1);
  age(path.join(h.scratch, 'loose.log'), HOLD_IDLE_DAYS + 1);
  const r = await runScratchHolding({ scratchRoot: h.scratch, agentIds: [AGENT], agents: [], cited: [], dryRun: false, nowMs: Date.now(), log: () => {} });
  assert.equal(r.held.length, 0);
  assert.ok(fs.existsSync(path.join(h.scratch, 'unowned-pre-hive', 'old', 'x.txt')));
  assert.ok(fs.existsSync(path.join(h.scratch, 'loose.log')));
});

// ── 7b. the scan reaches deeper under agent scratch roots ─────────────────────

test('findProjects descends SCRATCH_SCAN_DEPTH under an agent scratch root, and only 2 elsewhere', async (t) => {
  const h = holdFixture(t);
  const deep = path.join(h.own, 'reel', 'projects', 'nested');
  fs.mkdirSync(deep, { recursive: true });
  git(deep, 'init', '-q');
  assert.ok(SCRATCH_SCAN_DEPTH >= 4);
  assert.deepEqual((await findProjects([h.scratch])).repos, [], 'the default depth misses it');
  assert.deepEqual((await findProjects([{ path: h.scratch, depth: SCRATCH_SCAN_DEPTH }])).repos, [deep]);
});

// ── 8. vault citations ───────────────────────────────────────────────────────

test('vaultCitedScratchPaths reads every spelling of a cited scratch path, expands braces and skips bare roots', (t) => {
  const h = holdFixture(t);
  const vault = path.join(h.root, 'Vault');
  put(vault, '.obsidian/app.json', '{}');
  put(vault, 'Game/Doggos.md', 'Backup in `~/.hive-scratch/grookey-x/DoggosInDungeon-grookey-aggro-vscode-backup` stays.\n');
  put(vault, 'Notes/a.md', [
    'See /media/x/Programming/.hive-scratch/w1-abc123/reel-capture-20261010/builds/, and',
    'logs at .hive-scratch/w1-abc123/unity-results/title-shot-{1,3}/{result.json,unity.log}.',
    'Agents keep files under .hive-scratch/<agent-id>/ and .hive-scratch/w1-abc123/ by rule.',
    'Bare .hive-scratch/ is the root.'
  ].join('\n'));
  put(vault, '.obsidian/ignored.md', '.hive-scratch/w1-abc123/never-read');
  const got = vaultCitedScratchPaths([vault], h.scratch, [AGENT, 'grookey-x']).sort();
  assert.deepEqual(got, [
    path.join(h.scratch, 'grookey-x', 'DoggosInDungeon-grookey-aggro-vscode-backup'),
    path.join(h.scratch, AGENT, 'reel-capture-20261010', 'builds'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-1', 'result.json'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-1', 'unity.log'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-3', 'result.json'),
    path.join(h.scratch, AGENT, 'unity-results', 'title-shot-3', 'unity.log')
  ].sort());
});

test('isProtected: a cited path, anything inside it and every parent of it, but not a sibling', () => {
  const cited = ['/s/a/reel/builds'];
  assert.equal(isProtected('/s/a/reel/builds', cited), true);
  assert.equal(isProtected('/s/a/reel/builds/x.mp4', cited), true);
  assert.equal(isProtected('/s/a/reel', cited), true);
  assert.equal(isProtected('/s/a/reel-old', cited), false);
  assert.equal(isProtected('/s/a/other', cited), false);
});

// ── wiring ───────────────────────────────────────────────────────────────────

test('the ops standup runs the reclaim and holding steps live, with vault citations, before formatting', () => {
  const scan = fs.readFileSync(path.join(__dirname, '..', 'src/main/standupScan.ts'), 'utf8');
  const body = scan.slice(scan.indexOf('export async function scanForStandup('), scan.indexOf('export function runStandupScanOffMain('));
  assert.match(body, /runReclaim\(/);
  assert.match(body, /runScratchHolding\(/);
  assert.match(body, /vaultCitedScratchPaths\(/);
  assert.match(body, /SCRATCH_SCAN_DEPTH/);
  assert.doesNotMatch(body, /dryRun:\s*true/, 'the scheduled step is live; dry runs are for the review script');
  assert.match(body, /formatReclaim\(/);
  const src = indexSource();
  const standup = src.slice(src.indexOf('function sendOpsStandup('), src.indexOf('function sendOpsStandupWith('));
  assert.match(standup, /hiveScratchRoot\(\)/);
  assert.match(standup, /runStandupScanOffMain\(/, 'the scan runs in the standup child, off Camp\'s main thread');
  const withBody = src.slice(src.indexOf('function sendOpsStandupWith('), src.indexOf('\n}\n', src.indexOf('function sendOpsStandupWith(')));
  assert.match(withBody, /body: top \+/, 'the scratch clean-up, led by work not on the remote, opens the standup');
});

test('formatReclaim points at log.jsonl only for live actions it logged, never in a dry run or for skips', () => {
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const report = (dryRun) => ({
    dryRun, kept: [], protected: [], failed: [], caches: [],
    removed: many(25, (i) => ({ path: `/s/a/wt${i}`, of: '/r', head: 'abc', sizeBytes: 1 })),
    skipped: many(25, (i) => ({ path: `/s/a/sk${i}`, owner: 'a', why: ['in use'] }))
  });
  const sections = (text) => text.split(/\n(?=[A-Z])/);
  const live = sections(formatReclaim(report(false), null, ''));
  assert.match(live.find((s) => s.startsWith('Removed')), /and 5 more \(log\.jsonl has each\)/);
  assert.doesNotMatch(live.find((s) => s.startsWith('Pushed worktrees')), /log\.jsonl/);
  assert.doesNotMatch(formatReclaim(report(true), null, ''), /log\.jsonl/);
});

// ── submodules: a worktree holding submodules is removed by the cleanup ──────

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

test('runReclaim removes a merged, clean worktree that holds a submodule whose commits are pushed', async (t) => {
  const f = fixture(t);
  const remote = libRemote(f);
  const done = f.wt('done');
  addSub(done, remote);
  const head = git(done, 'rev-parse', 'HEAD');
  f.land('done');
  const { report } = await reclaim(f);
  assert.equal(fs.existsSync(done), false, 'the worktree is gone');
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/done'), head, 'the branch ref is kept');
  assert.deepEqual(report.removed.map((r) => r.path), [done]);
  assert.deepEqual(report.failed, []);
});

test('runReclaim keeps a worktree whose submodule holds a commit no remote has', async (t) => {
  const f = fixture(t);
  const remote = libRemote(f);
  const done = f.wt('done');
  addSub(done, remote);
  commit(path.join(done, 'libs', 'sub'), 'local-only.txt');
  git(done, 'add', 'libs/sub');
  git(done, 'commit', '-qm', 'bump submodule');
  f.land('done');
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(done), 'the worktree stays');
  assert.equal(report.removed.length, 0);
  const named = [...report.skipped, ...report.failed].map((e) => JSON.stringify(e));
  assert.ok(named.some((s) => /not on any remote/.test(s)), named.join('\n'));
});
