'use strict';

// scratch-archive: an idle scratch checkout whose work is not on the remote is stored as a git ref in a LOCAL repo
// (refs/camp/archive/...), verified, and only then deleted. Nothing is pushed to a network remote, and any change
// between the archive and the delete keeps the checkout.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { scanLeftovers, LEFTOVER_IDLE_DAYS } = loadTs('src/main/leftovers.ts');
const { runReclaim, realReclaimDeps, ARCHIVE_MAX_BYTES, ARCHIVE_MAX_FILE_BYTES, ARCHIVE_REF_PREFIX, SCRATCH_SCAN_DEPTH } = loadTs('src/main/scratchReclaim.ts');

const DAY = 86_400_000;
const AGENT = 'w1-abc123';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=master', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'git ' + args.join(' ') + ': ' + r.stderr);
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
function ageIndex(repo, days) {
  const when = new Date(Date.now() - days * DAY);
  const idx = path.join(git(repo, 'rev-parse', '--absolute-git-dir'), 'index');
  fs.utimesSync(idx, when, when);
}
const deps = (now) => ({
  git: (cwd, args) => {
    try { return Promise.resolve(execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()); }
    catch { return Promise.resolve(null); }
  },
  sizeOf: () => Promise.resolve(1_000_000_000),
  now: () => now
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-archive-'));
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
  put(repo, 'tracked.txt', 'original\n');
  git(repo, 'add', '.gitignore', 'tracked.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'master');
  git(repo, 'remote', 'set-head', 'origin', 'master');
  git(repo, 'checkout', '-q', '-b', 'lime-side');
  /** A detached worktree whose one commit no branch and no remote holds. */
  const unpushed = (name) => {
    const p = path.join(own, name);
    git(repo, 'worktree', 'add', '-q', '-b', name, p, 'master');
    commit(p, name + '.txt');
    git(p, 'checkout', '-q', '--detach');
    git(repo, 'branch', '-q', '-D', name);
    ageIndex(p, LEFTOVER_IDLE_DAYS + 2);
    return p;
  };
  return { root, remote, repo, scratch, own, unpushed };
}

async function reclaim(f, { dryRun = false, days = LEFTOVER_IDLE_DAYS + 3, rdeps = realReclaimDeps, list } = {}) {
  const now = Date.now() + days * DAY;
  const found = list ?? await scanLeftovers([f.repo], [], {}, deps(now));
  const events = [];
  const report = await runReclaim(found, { scratchRoot: f.scratch, hiveRoot: path.join(f.scratch, 'no-hive'), agents: [], tasks: [], cited: [], dryRun, nowMs: now, log: (e) => events.push(e) }, rdeps);
  return { report, events };
}
const archiveRefs = (repo) => git(repo, 'for-each-ref', '--format=%(refname)', ARCHIVE_REF_PREFIX + '/').split('\n').filter(Boolean);

test('an unpushed detached worktree with a dirty and an untracked file is archived on top of its HEAD, then deleted', async (t) => {
  const f = fixture(t);
  const wt = f.unpushed('work');
  const oldHead = git(wt, 'rev-parse', 'HEAD');
  put(wt, 'tracked.txt', 'edited in the worktree\n');
  put(wt, 'notes/new.txt', 'untracked content\n');
  put(wt, 'Library/cache.bin', 'cache');
  const { report, events } = await reclaim(f);
  assert.deepEqual(report.archived.map((a) => a.path), [wt]);
  assert.deepEqual(report.kept, []);
  const a = report.archived[0];
  assert.equal(a.wip, true);
  assert.equal(a.of, f.repo);
  assert.match(a.ref, new RegExp('^' + ARCHIVE_REF_PREFIX + '/' + AGENT + '/work-' + a.commit.slice(0, 12) + '$'));
  assert.equal(git(f.repo, 'rev-parse', a.ref), a.commit, 'the ref is in the main repo');
  assert.equal(git(f.repo, 'rev-parse', a.ref + '^'), oldHead, 'the archive commit sits on the old HEAD');
  assert.equal(git(f.repo, 'show', a.ref + ':tracked.txt'), 'edited in the worktree');
  assert.equal(git(f.repo, 'show', a.ref + ':notes/new.txt'), 'untracked content');
  assert.equal(git(f.repo, 'show', a.ref + ':work.txt'), 'work.txt');
  assert.equal(fs.existsSync(wt), false, 'the worktree is gone');
  const ev = events.find((e) => e.kind === 'leftover-archived');
  assert.ok(ev, 'the archive is logged');
  assert.deepEqual({ path: ev.path, of: ev.of, ref: ev.ref, commit: ev.commit, wip: ev.wip, sizeBytes: ev.sizeBytes }, { ...a });
  assert.equal(spawnSync('git', ['-C', f.remote, 'for-each-ref', 'refs/camp']).stdout.toString(), '', 'nothing reached the remote');
});

test('an ignored file is not stored in the archive, and one that is not a cache keeps the tree', async (t) => {
  const f = fixture(t);
  const cache = f.unpushed('cache');
  put(cache, 'Library/big.bin', 'cache');
  put(cache, 'Assets/a.txt', 'asset');
  const { report } = await reclaim(f);
  const a = report.archived.find((x) => x.path === cache);
  assert.ok(a);
  const files = git(f.repo, 'ls-tree', '-r', '--name-only', a.ref).split('\n');
  assert.ok(files.includes('Assets/a.txt'));
  assert.ok(!files.some((n) => n.startsWith('Library/')), 'Library/ is ignored: ' + files.join(','));

  const secret = f.unpushed('secret');
  put(secret, 'keys.secret', 'ignored but not a cache');
  const second = await reclaim(f);
  assert.ok(fs.existsSync(secret), 'an ignored non-cache file is lost with the folder, so the tree stays');
  assert.ok(second.report.skipped.some((s) => s.path === secret && /ignored files/.test(s.why.join(';'))));
});

test('a file over the per-file cap keeps the checkout, with no ref and nothing deleted', async (t) => {
  const f = fixture(t);
  const wt = f.unpushed('huge');
  const big = path.join(wt, 'big.bin');
  const fd = fs.openSync(big, 'w');
  fs.ftruncateSync(fd, ARCHIVE_MAX_FILE_BYTES + 1);
  fs.closeSync(fd);
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(big) && fs.existsSync(wt), 'nothing deleted');
  assert.deepEqual(report.archived, []);
  const k = report.kept.find((x) => x.path === wt);
  assert.ok(k, 'named to its owner');
  assert.match(k.why.join(';'), /big\.bin.*cap/);
  assert.deepEqual(archiveRefs(f.repo), []);
});

test('many files under the per-file cap that together pass the total cap keep the checkout', async (t) => {
  const f = fixture(t);
  const wt = f.unpushed('many');
  const each = ARCHIVE_MAX_FILE_BYTES - 1;
  const n = Math.floor(ARCHIVE_MAX_BYTES / each) + 1;
  for (let i = 0; i < n; i++) {
    const fd = fs.openSync(path.join(wt, 'part' + i + '.bin'), 'w');
    fs.ftruncateSync(fd, each);
    fs.closeSync(fd);
  }
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(wt));
  assert.deepEqual(report.archived, []);
  assert.match(report.kept.find((x) => x.path === wt)?.why.join(';') ?? '', /total.*cap/);
  assert.deepEqual(archiveRefs(f.repo), []);
});

test('a change made after the archive and before the delete keeps the checkout', async (t) => {
  const f = fixture(t);
  const wt = f.unpushed('racy');
  put(wt, 'tracked.txt', 'before\n');
  let reads = 0;
  const racing = {
    ...realReclaimDeps,
    gitWith: (cwd, args, env) => {
      if (args[0] === 'read-tree' && ++reads === 2) put(wt, 'tracked.txt', 'changed after the archive\n');
      return realReclaimDeps.gitWith(cwd, args, env);
    }
  };
  const { report } = await reclaim(f, { rdeps: racing });
  assert.equal(reads, 2, 'the tree is measured again just before the delete');
  assert.ok(fs.existsSync(wt), 'the checkout stays');
  assert.deepEqual(report.archived, []);
  assert.ok(report.skipped.some((s) => s.path === wt && /changed after/.test(s.why.join(';'))));
  assert.equal(fs.readFileSync(path.join(wt, 'tracked.txt'), 'utf8'), 'changed after the archive\n');
});

test('a locked worktree is kept and no ref is written', async (t) => {
  const f = fixture(t);
  const wt = f.unpushed('locked');
  git(f.repo, 'worktree', 'lock', wt);
  const { report } = await reclaim(f);
  assert.ok(fs.existsSync(wt));
  assert.ok(report.skipped.some((s) => s.path === wt && /locked/.test(s.why.join(';'))));
  assert.deepEqual(archiveRefs(f.repo), []);
});

test('a dry run plans the archive and writes no ref, no object and no deletion', async (t) => {
  const f = fixture(t);
  const wt = f.unpushed('dry');
  put(wt, 'tracked.txt', 'dirty\n');
  const objectsBefore = git(f.repo, 'count-objects', '-v');
  const { report, events } = await reclaim(f, { dryRun: true });
  assert.deepEqual(report.archived.map((a) => a.path), [wt]);
  assert.equal(report.archived[0].wip, true);
  assert.ok(fs.existsSync(wt));
  assert.deepEqual(archiveRefs(f.repo), []);
  assert.equal(git(f.repo, 'count-objects', '-v'), objectsBefore);
  assert.equal(events.length, 0);
  assert.equal(git(wt, 'status', '--porcelain'), 'M tracked.txt');
});

// ── clones ────────────────────────────────────────────────────────────────────

function cloneOf(f, name) {
  const p = path.join(f.own, name);
  git(f.root, 'clone', '-q', f.repo, p);
  return p;
}

test('a clone of a local original with an unpushed commit and dirty work is archived into the original, then deleted', async (t) => {
  const f = fixture(t);
  const c = cloneOf(f, 'Game-clone');
  const oldHead = commit(c, 'c.txt', 'clone commit\n');
  put(c, 'tracked.txt', 'dirty in clone\n');
  put(c, 'extra/u.txt', 'untracked in clone\n');
  const now = Date.now() + (LEFTOVER_IDLE_DAYS + 3) * DAY;
  const list = await scanLeftovers([f.repo, { path: f.scratch, depth: SCRATCH_SCAN_DEPTH }], [], {}, deps(now));
  const l = list.find((x) => x.path === c);
  assert.equal(l?.kind, 'clone');
  assert.equal(l.of, f.repo);
  const { report, events } = await reclaim(f, { list });
  const a = report.archived.find((x) => x.path === c);
  assert.ok(a, JSON.stringify(report));
  assert.equal(a.of, f.repo);
  assert.equal(git(f.repo, 'rev-parse', a.ref), a.commit, 'the ref landed in the original');
  assert.equal(git(f.repo, 'rev-parse', a.ref + '^'), oldHead);
  assert.equal(git(f.repo, 'show', a.ref + ':c.txt'), 'clone commit');
  assert.equal(git(f.repo, 'show', a.ref + ':tracked.txt'), 'dirty in clone');
  assert.equal(git(f.repo, 'show', a.ref + ':extra/u.txt'), 'untracked in clone');
  assert.equal(fs.existsSync(c), false, 'the clone directory is deleted');
  assert.ok(events.some((e) => e.kind === 'leftover-archived' && e.path === c));
  assert.equal(spawnSync('git', ['-C', f.remote, 'for-each-ref', 'refs/camp']).stdout.toString(), '', 'nothing reached the remote');
});

test('a clone whose original is a scratch clone is archived into the first origin outside the scratch root', async (t) => {
  const f = fixture(t);
  const c = cloneOf(f, 'Game-clone');
  const other = cloneOf(f, 'Game-other');
  commit(c, 'c.txt');
  const leftover = { kind: 'clone', path: c, of: other, reason: 'idle', lastTouchedMs: 0, sizeBytes: 1 };
  const { report } = await reclaim(f, { list: [leftover] });
  assert.ok(!fs.existsSync(c));
  assert.equal(report.archived.length, 1);
  assert.equal(report.archived[0].of, f.repo);
  assert.equal(archiveRefs(f.repo).length, 1);
  assert.deepEqual(archiveRefs(other), []);
});

test('a worktree whose main repo is a scratch clone is archived into the main repo origin outside scratch', async (t) => {
  const f = fixture(t);
  const main = cloneOf(f, 'Game-main');
  const wt = path.join(f.own, 'wt-of-clone');
  git(main, 'worktree', 'add', '-q', '--detach', wt);
  const sha = commit(wt, 'w.txt');
  const leftover = { kind: 'worktree', path: wt, of: main, head: sha, reason: 'idle', lastTouchedMs: 0, sizeBytes: 1, pushed: false, unpushed: null, dirty: false };
  const { report } = await reclaim(f, { list: [leftover] });
  assert.ok(!fs.existsSync(wt));
  assert.equal(report.archived.length, 1);
  assert.equal(report.archived[0].of, f.repo);
  assert.equal(git(f.repo, 'rev-parse', archiveRefs(f.repo)[0]), sha);
  assert.deepEqual(archiveRefs(main), []);
});

test('an archive target under the scratch root is never picked: with no origin outside it the checkout is kept', async (t) => {
  const f = fixture(t);
  const a = cloneOf(f, 'Game-a');
  git(f.root, 'clone', '-q', a, path.join(f.own, 'Game-b'));
  const b = path.join(f.own, 'Game-b');
  const wt = path.join(f.own, 'wt-b');
  git(b, 'worktree', 'add', '-q', '--detach', wt);
  const sha = commit(wt, 'w.txt');
  // the whole chain b -> a is under scratch; cut a's origin so nothing outside is reachable
  git(a, 'remote', 'remove', 'origin');
  const leftover = { kind: 'worktree', path: wt, of: b, head: sha, reason: 'idle', lastTouchedMs: 0, sizeBytes: 1, pushed: false, unpushed: null, dirty: false };
  const { report } = await reclaim(f, { list: [leftover] });
  assert.ok(fs.existsSync(wt));
  assert.deepEqual(report.archived, []);
  assert.match(report.kept.map((k) => k.why.join(';')).join('|'), /under the scratch root/);
  assert.deepEqual(archiveRefs(a), []);
  assert.deepEqual(archiveRefs(b), []);
});

test('a clone whose target is not a local repo folder is refused and kept', async (t) => {
  const f = fixture(t);
  const c = cloneOf(f, 'Game-clone');
  commit(c, 'c.txt');
  const notRepo = path.join(f.root, 'plain-folder');
  fs.mkdirSync(notRepo);
  const targets = ['https://example.com/x/Game.git', 'git@example.com:x/Game.git', 'example.com:x/Game', 'relative/Game', path.join(f.root, 'missing'), notRepo];
  for (const of of targets) {
    const leftover = { kind: 'clone', path: c, of, reason: 'idle', lastTouchedMs: 0, sizeBytes: 1 };
    const { report } = await reclaim(f, { list: [leftover] });
    assert.ok(fs.existsSync(c), 'kept for ' + of);
    assert.deepEqual(report.archived, [], of);
    assert.match(report.kept.map((k) => k.why.join(';')).join('|'), /archive target/, of);
  }
});
