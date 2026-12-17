'use strict';

require('../test-support/fixture-identity.cjs');

// Card task-20261214224936-784: the gate fetched another card's branch into the repo's shared FETCH_HEAD while the merge tool ran,
// and the tool cherry-picked that commit and reported it as its own newHead. The tool now fetches into a ref of its own, takes the
// per-repo merge lock the gate also takes, and returns ok only when every commit of its branch is on the target by patch id.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');
const { withRepoMergeLock, mergeLockPath } = loadTs('src/main/repoMergeLock.ts');

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
const sha = (dir, ref) => git('-C', dir, 'rev-parse', ref).stdout.trim();
function commit(dir, file, text, message = file) {
  fs.writeFileSync(path.join(dir, file), text);
  git('-C', dir, 'add', file);
  const res = git('-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', message);
  assert.equal(res.status, 0, res.stderr);
}
const subjects = (dir, ref) => git('-C', dir, 'log', '--format=%s', ref).stdout.trim().split('\n');

/** repo on main, a worker clone with branch "mine" (two commits), and the target moved on so the tool cherry-picks. */
function fixture(tmp) {
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt');
  git('init', '-b', 'main', repo);
  commit(repo, 'base.txt', 'base\n');
  git('clone', '-q', repo, wt);
  git('-C', wt, 'checkout', '-q', '-b', 'mine');
  commit(wt, 'mine1.txt', '1\n', 'mine 1');
  commit(wt, 'mine2.txt', '2\n', 'mine 2');
  git('-C', repo, 'branch', 'other');
  git('-C', repo, 'switch', '-q', 'other');
  commit(repo, 'other.txt', 'o\n', 'other card');
  git('-C', repo, 'switch', '-q', 'main');
  commit(repo, 'moved.txt', 'm\n', 'target moved');
  return { repo, wt };
}

test('a fetch of another branch into FETCH_HEAD during the merge does not change what the tool lands', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-race-'));
  try {
    const { repo, wt } = fixture(tmp);
    // The gate's preflight runs "git fetch <worktree> <branch>" in the same repo; a post-checkout hook does it right after the tool's switch.
    const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, `#!/bin/sh\ngit fetch -q . refs/heads/other\n`, { mode: 0o755 });

    const res = mergeBranch({ repo, worktree: wt, branch: 'mine', target: 'main' });

    assert.equal(res.ok, true, res.error);
    assert.equal(res.mode, 'cherry-pick');
    assert.deepEqual(subjects(repo, 'main'), ['mine 2', 'mine 1', 'target moved', 'base.txt']);
    assert.equal(res.newHead, sha(repo, 'main'));
    assert.equal(git('-C', repo, 'for-each-ref', 'refs/camp-merge').stdout.trim(), '', 'the private fetch ref is removed');
  } finally {
    rmTree(tmp);
  }
});

test('a commit of the branch lost during the picks fails the merge and names it, never a false ok', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-race-'));
  try {
    const { repo, wt } = fixture(tmp);
    const start = sha(repo, 'main');
    const first = sha(wt, 'mine~1');
    // Another writer drops the first pick and lands its own commit in the same moment.
    const hook = path.join(repo, '.git', 'hooks', 'post-commit');
    const flag = path.join(tmp, 'fired');
    fs.writeFileSync(hook, `#!/bin/sh\n[ -e '${flag}' ] && exit 0\ntouch '${flag}'\ngit reset -q --hard HEAD~1\ngit cherry-pick other >/dev/null\n`, { mode: 0o755 });

    const res = mergeBranch({ repo, worktree: wt, branch: 'mine', target: 'main' });

    assert.equal(res.ok, false, 'the old tool returned ok with newHead on the other card\'s commit');
    assert.match(res.error, /Merge not verified/);
    assert.match(res.error, new RegExp(first.slice(0, 12)));
    assert.equal(res.newHead, undefined);
    // The other card's commit is on the target: it is left in place, not rewound.
    assert.ok(subjects(repo, 'main').includes('other card'));
    assert.match(res.error, /left at/);
    assert.notEqual(sha(repo, 'main'), start);
  } finally {
    rmTree(tmp);
  }
});

test('the tool waits for the gate holding the repo merge lock, then lands on top of what the gate merged', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-race-'));
  try {
    const { repo, wt } = fixture(tmp);
    const lock = mergeLockPath(repo);
    // The test plays Camp main's gate: it takes the lock and lands "other" on main. The tool runs in a child whose lock sleep is
    // instrumented, so the gate lets go only once the tool has provably blocked on the lock. No clock decides the order.
    fs.writeFileSync(lock, JSON.stringify({ who: 'gate' }), { flag: 'wx' });
    assert.equal(git('-C', repo, 'cherry-pick', 'other').status, 0);
    // The old shape released the lock on a 1s timer and failed when the tool started later than that. The tool starts this late on purpose, so
    // the test proves the order never depends on how fast the tool starts.
    const SLOW_TOOL_START_MS = 1500;
    const blocked = path.join(tmp, 'blocked');
    const out = path.join(tmp, 'result.json');
    const loadTsPath = path.resolve(__dirname, '../test-support/load-ts.cjs');
    const tool = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const slowUntil = Date.now() + ${SLOW_TOOL_START_MS};
      while (Date.now() < slowUntil);
      const realWait = Atomics.wait;
      Atomics.wait = (...a) => { fs.writeFileSync(${JSON.stringify(blocked)}, 'waiting'); return realWait(...a); };
      const { mergeBranch } = require(${JSON.stringify(loadTsPath)})('src/main/campTools.ts');
      fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(mergeBranch({ repo: ${JSON.stringify(repo)}, worktree: ${JSON.stringify(wt)}, branch: 'mine', target: 'main' })));
    `], { stdio: 'inherit', cwd: path.resolve(__dirname, '..') });
    const exited = new Promise((r) => tool.on('exit', r));
    // Poll for the marker; the loop ends on the tool blocking or on the tool exiting without ever blocking (a failure asserted below).
    let done = false;
    exited.then(() => { done = true; });
    while (!fs.existsSync(blocked) && !done) await new Promise((r) => setTimeout(r, 10));
    assert.ok(fs.existsSync(blocked), 'the tool blocked on the held lock');
    assert.ok(!fs.existsSync(out), 'the tool had not merged while the gate held the lock');
    fs.rmSync(lock);
    assert.equal(await exited, 0);
    const res = JSON.parse(fs.readFileSync(out, 'utf8'));

    assert.equal(res.ok, true, res.error);
    assert.deepEqual(subjects(repo, 'main').slice(0, 3), ['mine 2', 'mine 1', 'other card']);
    assert.equal(fs.existsSync(lock), false);
  } finally {
    rmTree(tmp);
  }
});

test('a lock held past the wait refuses the merge and leaves the target alone; a stale lock is taken over', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-race-'));
  try {
    const repo = path.join(tmp, 'repo');
    git('init', '-b', 'main', repo);
    commit(repo, 'base.txt', 'base\n');
    const lock = mergeLockPath(repo);
    fs.writeFileSync(lock, JSON.stringify({ who: 'gate: x -> main' }));
    let ran = false;
    const held = withRepoMergeLock(repo, 'test', () => { ran = true; }, { waitMs: 50, pause: () => {} });
    assert.equal(held.ok, false);
    assert.equal(ran, false);
    assert.match(held.error, /gate: x -> main/);
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(lock, old, old);
    const taken = withRepoMergeLock(repo, 'test', () => 7);
    assert.deepEqual(taken, { ok: true, value: 7 });
    assert.equal(fs.existsSync(lock), false);
  } finally {
    rmTree(tmp);
  }
});


/** A real second taker in another process: the lock module itself, holding for holdMs. Writes start/end times to marks. */
function holdInChild(repo, holdMs, marks, staleMs) {
  const loader = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');
  const src = `
    const fs = require('node:fs');
    const { withRepoMergeLock } = require(${JSON.stringify(loader)})('src/main/repoMergeLock.ts');
    const r = withRepoMergeLock(${JSON.stringify(repo)}, 'child holder', () => {
      fs.writeFileSync(${JSON.stringify(marks)}, JSON.stringify({ start: Date.now() }));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
      fs.writeFileSync(${JSON.stringify(marks)}, JSON.stringify({ start: 0, end: Date.now() }));
    }, { staleMs: ${staleMs ?? 600000} });
    if (!r.ok) { console.error(r.error); process.exit(2); }`;
  return spawn(process.execPath, ['-e', src], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'ignore', 'pipe'] });
}
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitStarted(marks, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if (JSON.parse(fs.readFileSync(marks, 'utf8')).start) return; } catch { /* not yet */ }
    block(20);
  }
  throw new Error('child holder never took the lock');
}
const exited = (child) => new Promise((resolve) => child.on('exit', (code) => resolve(code)));

test('two waiters race the stale takeover: the one that saw the old lock never deletes the fresh lock the other took (fails on stat-then-rm)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-race-784-'));
  try {
    const repo = path.join(tmp, 'repo');
    git('init', '-b', 'main', repo);
    commit(repo, 'base.txt', 'base\n');
    const lock = mergeLockPath(repo);
    fs.writeFileSync(lock, JSON.stringify({ who: 'dead holder' }));
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(lock, old, old);
    const marks = path.join(tmp, 'marks.json');
    let child = null;
    let bRanAt = 0;
    // B has read the old lock as stale; before it removes it, A (another process) takes it over and starts its merge.
    const b = withRepoMergeLock(repo, 'waiter B', () => { bRanAt = Date.now(); return 'B'; }, {
      waitMs: 20000,
      beforeTakeover: () => { if (child) return; child = holdInChild(repo, 800, marks, 60_000); waitStarted(marks); },
    });
    const code = await exited(child);
    assert.equal(code, 0, 'A took the stale lock and merged');
    const { end } = JSON.parse(fs.readFileSync(marks, 'utf8'));
    assert.deepEqual(b, { ok: true, value: 'B' });
    assert.ok(end > 0 && bRanAt >= end, `B ran at ${bRanAt}, before A released at ${end}: both held the lock`);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(`${lock}.takeover`), false, 'takeover guard released');
  } finally {
    rmTree(tmp);
  }
});

test('the gate (attemptApprovedMerge) waits for a merge lock another process holds: fails if approvedMerge drops withRepoMergeLock', async () => {
  const { attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-race-784-gate-'));
  try {
    const repo = path.join(tmp, 'repo');
    const remote = path.join(tmp, 'remote.git');
    const wt = path.join(tmp, 'scratch', 'w1', 'MD-worker');
    git('init', '-q', '-b', 'main', repo);
    commit(repo, 'base.txt', 'base\n');
    git('init', '-q', '--bare', remote);
    git('-C', repo, 'remote', 'add', 'origin', remote);
    git('-C', repo, 'push', '-q', '-u', 'origin', 'main');
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git('-C', repo, 'worktree', 'add', '-q', '-b', 'w1/feature', wt, 'main');
    commit(wt, 'feature.txt', 'feature\n');
    const head = sha(wt, 'HEAD');
    const marks = path.join(tmp, 'marks.json');
    const child = holdInChild(repo, 1200, marks);
    waitStarted(marks);
    const r = attemptApprovedMerge({ type: 'merge', repo, worktree: wt, branch: 'w1/feature', target: 'main', head, q: 'merge?' });
    const doneAt = Date.now();
    assert.equal(await exited(child), 0);
    const { end } = JSON.parse(fs.readFileSync(marks, 'utf8'));
    assert.notEqual(r.kind, 'exception', JSON.stringify(r));
    assert.equal(sha(repo, 'main'), head, 'the gate merged once the lock was free');
    assert.ok(doneAt >= end, `the gate merged at ${doneAt}, before the holder released at ${end}`);
  } finally {
    rmTree(tmp);
  }
});
