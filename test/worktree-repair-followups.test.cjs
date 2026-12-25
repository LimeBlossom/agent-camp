'use strict';

/**
 * camp-worktree-repair-followups: the card spawn never clones a submodule over the network (it
 * skips one the main checkout has not initialised) and names a failed repair in its refusal; a
 * broken worker tree is a structured flag, not a text match; a tracked edit in the worker tree
 * neither blocks the approved merge nor lets cleanup remove the tree; and a case-only name
 * collision under core.ignorecase reuses the agent's own tree or picks a free name, with a
 * deterministic clone failure held instead of retried every minute.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const { ensureCardClone, gitRun } = loadTs('src/main/cardClone.ts');
const { ensureSubmodules } = loadTs('src/main/worktreeSubmodules.ts');
const { attemptApprovedMerge, mergedWorkerBody, cleanupMergedWorktree } = loadTs('src/main/approvedMerge.ts');

const BASE = 'lime/local';
const gitRaw = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=Fx', '-c', 'user.email=fx@example.com', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
const git = (cwd, ...args) => {
  const r = gitRaw(cwd, ...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
};

/** A repo on lime/local with submodule `Assets/Lib`; `keepSource` leaves the submodule's own
 *  repo reachable, so a network-style clone from its URL would succeed. */
function fixture(t, { keepSource = false, submodule = true } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-wtfix-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', BASE);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  if (submodule) {
    const src = path.join(tmp, 'lib-src');
    fs.mkdirSync(src);
    git(src, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(src, 'lib.txt'), 'lib v1\n');
    git(src, 'add', 'lib.txt');
    git(src, 'commit', '-q', '-m', 'lib');
    git(repo, 'submodule', 'add', '-q', src, 'Assets/Lib');
  }
  git(repo, 'commit', '-q', '-m', 'base');
  if (submodule && !keepSource) fs.renameSync(path.join(tmp, 'lib-src'), path.join(tmp, 'lib-src-gone'));
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const req = (extra = {}) => ({
    repo, cardId: 'card-x', base: BASE, own, scratchRoots: [scratch],
    dir: path.join(own, 'repo-Fx'), branch: 'fx/card-x', ...extra
  });
  return { tmp, repo, scratch, own, req };
}

function waitForPath(target, operation, setTimer = setTimeout, clearTimer = clearTimeout) {
  let watcher;
  let watchdog;
  const marker = new Promise((resolve, reject) => {
    if (fs.existsSync(target)) { resolve('marker'); return; }
    watcher = fs.watch(path.dirname(target), (_event, name) => {
      if ((!name || name.toString() === path.basename(target)) && fs.existsSync(target)) resolve('marker');
    });
    watcher.on('error', reject);
    if (fs.existsSync(target)) resolve('marker');
  });
  const completed = Promise.resolve(operation).then(() => 'operation');
  const timedOut = new Promise((resolve) => { watchdog = setTimer(() => resolve('timeout'), 10_000); });
  return Promise.race([marker, completed, timedOut]).then((winner) => {
    if (winner === 'marker') return;
    if (winner === 'operation') throw new Error(`operation completed before ${target} appeared`);
    throw new Error(`timed out waiting for ${target}`);
  }).finally(() => {
    watcher?.close();
    if (watchdog !== undefined) clearTimer(watchdog);
  });
}

/** Resolves once `target` exists; rejects if it has not appeared within `ms`. Polls on the real timer. */
async function waitForFile(target, ms, setTimer = setTimeout) {
  const deadline = Date.now() + ms;
  while (!fs.existsSync(target)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${target}`);
    await new Promise((resolve) => setTimer(resolve, 10));
  }
}

/** ensureCardClone whose add timeout is held until the hook creates `ready`, then fired: the kill
 *  lands after what the test needs, however slow git is. No other git run uses a 120_000 ms timer. */
async function killAddWhenReady(f, ready, extra = {}) {
  const originalSetTimeout = global.setTimeout;
  let killAdd;
  global.setTimeout = (callback, delay, ...args) => {
    if (delay !== 120_000) return originalSetTimeout(callback, delay, ...args);
    killAdd = () => callback(...args);
    return undefined;
  };
  try {
    let settled = false;
    const result = ensureCardClone(f.req({ ...extra, addTimeoutMs: 120_000 })).finally(() => { settled = true; });
    await until(() => settled || fs.existsSync(ready));
    assert.ok(fs.existsSync(ready), 'the hook is ready before the add ends');
    killAdd();
    return await result;
  } finally {
    global.setTimeout = originalSetTimeout;
  }
}

/** A post-checkout hook that runs `body`, marks itself ready, then stays until killed. */
function stallingHook(f, body = '') {
  const ready = path.join(f.tmp, 'hook-ready');
  fs.writeFileSync(path.join(f.repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\n${body}: > "${ready}"\nexec sleep 30\n`, { mode: 0o755 });
  return ready;
}

// (1) no silent network clone

test('a card spawn skips a submodule the main checkout never initialised, even when its URL is reachable', async (t) => {
  const f = fixture(t, { keepSource: true });
  const main2 = path.join(f.tmp, 'main2');
  git(f.tmp, 'clone', '-q', '-b', BASE, f.repo, main2);
  assert.equal(fs.existsSync(path.join(main2, '.git', 'modules')), false, 'fixture: no module store');
  const got = await ensureCardClone(f.req({ repo: main2 }));
  assert.ok('cwd' in got, JSON.stringify(got));
  const gitdir = git(got.cwd, 'rev-parse', '--absolute-git-dir');
  assert.equal(fs.existsSync(path.join(gitdir, 'modules')), false, 'nothing cloned from the URL');
  const r = await ensureSubmodules(got.cwd);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.fixed, []);
  assert.deepEqual(r.skipped, ['Assets/Lib']);
});

test('a broken submodule link with no module store to relink from is named in the refusal, and held', async (t) => {
  const f = fixture(t);
  const victim = path.join(f.own, 'repo-Fx');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/card-x', victim, BASE);
  const sub = path.join(victim, 'Assets', 'Lib');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'lib.txt'), 'lib v1\n');
  fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${path.join(f.tmp, 'pruned', 'modules', 'Assets', 'Lib')}\n`);
  rmTree(path.join(f.repo, '.git', 'modules'));
  assert.notEqual(gitRaw(victim, 'status', '--porcelain').status, 0, 'fixture: status dies');
  const got = await ensureCardClone(f.req());
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.match(got.error, /broken worktree/);
  assert.match(got.error, /Assets\/Lib/, 'the submodule report reaches the refusal');
  assert.match(got.error, /module store/);
  assert.equal(got.hold, true, 'a retry cannot fix it, so wakes wait');
});

// (2) structured broken flag

test('an untracked file named "this is broken.txt" is a dirty tree, not a broken one', async (t) => {
  const f = fixture(t, { submodule: false });
  const wt = path.join(f.own, 'repo-Fx');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/card-x', wt, BASE);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature\n');
  git(wt, 'add', 'feature.txt');
  git(wt, 'commit', '-q', '-m', 'feature');
  fs.writeFileSync(path.join(wt, 'this is broken.txt'), 'x\n');
  const tip = git(wt, 'rev-parse', 'HEAD');
  const action = { type: 'merge', repo: f.repo, worktree: wt, branch: 'fx/card-x', target: BASE, head: tip };
  const a = attemptApprovedMerge(action);
  assert.equal(a.kind, 'merged', JSON.stringify(a));
  assert.equal(a.worktreeProblem.broken, false);
  assert.match(a.worktreeProblem.detail, /this is broken\.txt/);
  const body = mergedWorkerBody({ id: 'c' }, action, 'good', a.head, undefined, a.worktreeProblem);
  assert.match(body, /was not clean at the merge/);
  assert.doesNotMatch(body, /needs repair/);
});

// (3) dirty tracked files

test('a tracked edit in the worker tree does not block the merge, and cleanup keeps that tree', async (t) => {
  const f = fixture(t, { submodule: false });
  const wt = path.join(f.own, 'repo-Fx');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/card-x', wt, BASE);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature\n');
  git(wt, 'add', 'feature.txt');
  git(wt, 'commit', '-q', '-m', 'feature');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'edited after the ask\n');
  const tip = git(wt, 'rev-parse', 'HEAD');
  const action = { type: 'merge', repo: f.repo, worktree: wt, branch: 'fx/card-x', target: BASE, head: tip };
  const a = attemptApprovedMerge(action);
  assert.equal(a.kind, 'merged', JSON.stringify(a));
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), tip);
  assert.equal(a.worktreeProblem.broken, false);
  assert.match(a.worktreeProblem.detail, /a\.txt/);
  for (const enabled of [true, undefined]) {
    const c = cleanupMergedWorktree({ repo: f.repo, worktree: wt, branch: 'fx/card-x', target: BASE, head: tip, workerId: 'fx-1', scratchRoot: f.scratch, enabled });
    assert.equal(c.removed, false, c.reason);
    assert.ok(fs.existsSync(path.join(wt, 'a.txt')));
    assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'edited after the ask\n');
  }
});

// (4) case-only collision under core.ignorecase

test('ignorecase: the agent\'s own tree registered under another case is reused, not re-added', async (t) => {
  const f = fixture(t, { submodule: false });
  git(f.repo, 'config', 'core.ignorecase', 'true');
  const old = path.join(f.own, 'repo-fx');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/old', old, BASE);
  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.cwd, old);
  assert.equal(git(old, 'symbolic-ref', '--short', 'HEAD'), 'fx/card-x');
  assert.equal(fs.existsSync(path.join(f.own, 'repo-Fx')), false);
});

test('ignorecase: a case-colliding tree that is not the agent\'s own gets a free name beside it', async (t) => {
  const f = fixture(t, { submodule: false });
  git(f.repo, 'config', 'core.ignorecase', 'true');
  const other = path.join(f.scratch, 'FX-1', 'repo-Fx');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/other', other, BASE);
  const dir = path.join(f.scratch, 'fx-1', 'repo-Fx');
  const got = await ensureCardClone(f.req({ dir }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.notEqual(got.cwd.toLowerCase(), other.toLowerCase());
  assert.ok(got.cwd.startsWith(f.own + path.sep));
  assert.equal(git(got.cwd, 'symbolic-ref', '--short', 'HEAD'), 'fx/card-x');
  assert.equal(git(other, 'symbolic-ref', '--short', 'HEAD'), 'fx/other', 'the other tree is untouched');
});

test('a failed git worktree add (an unresolvable base) is held, so the agent is not re-spawned every minute on it', async (t) => {
  const f = fixture(t, { submodule: false });
  const got = await ensureCardClone(f.req({ base: 'no-such-base' }));
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.match(got.error, /worktree add/);
  assert.equal(got.hold, true);
});

test('core.ignorecase=false: repo-Fx is its own tree beside a registered repo-fx', async (t) => {
  const f = fixture(t, { submodule: false });
  git(f.repo, 'config', 'core.ignorecase', 'false');
  const other = path.join(f.own, 'repo-fx');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/old', other, BASE);
  // An unmerged commit, so repo-fx is not a free folder the card would recycle (card 2180).
  git(other, 'commit', '-q', '--allow-empty', '-m', 'open work');
  const dir = path.join(f.own, 'repo-Fx');
  const got = await ensureCardClone(f.req({ dir }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.cwd, dir);
  assert.equal(git(other, 'symbolic-ref', '--short', 'HEAD'), 'fx/old', 'repo-fx untouched');
});

test('a transient git worktree add failure (a ref lock) is not held, so the next wake retries', async (t) => {
  const f = fixture(t, { submodule: false });
  const lock = path.join(f.repo, '.git', 'refs', 'heads', 'fx', 'card-x.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const got = await ensureCardClone(f.req());
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.match(got.error, /worktree add/);
  assert.match(got.error, /lock/);
  assert.equal(got.hold, undefined);
  fs.rmSync(lock);
  const retry = await ensureCardClone(f.req());
  assert.ok('cwd' in retry, JSON.stringify(retry));
});

test('a worktree add that git reports as done but leaves no usable tree is held', async (t) => {
  const f = fixture(t, { submodule: false });
  const hook = path.join(f.repo, '.git', 'hooks', 'post-checkout');
  fs.writeFileSync(hook, '#!/bin/sh\necho "gitdir: /nonexistent/md-wtfix" > .git\nexit 0\n', { mode: 0o755 });
  const got = await ensureCardClone(f.req());
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.match(got.error, /worktree add/);
  assert.equal(got.hold, true, 'git exited 0, so nothing marks it transient');
});

test('a worktree add killed on its timeout is not held, so the next wake retries', async (t) => {
  const f = fixture(t, { submodule: false });
  const got = await killAddWhenReady(f, stallingHook(f));
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.match(got.error, /worktree add/);
  assert.equal(got.hold, undefined, 'a timeout may pass, so the next wake retries');
});

test('a killed worktree add is rolled back, so the retry gets a complete tree on a branch it creates', async (t) => {
  const f = fixture(t, { submodule: false });
  const got = await killAddWhenReady(f, stallingHook(f));
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.equal(got.hold, undefined);
  assert.equal(fs.existsSync(f.req().dir), false, 'the half-made tree is removed');
  assert.equal(gitRaw(f.repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/fx/card-x').status, 1, 'the branch this call created is deleted');
  fs.rmSync(path.join(f.repo, '.git', 'hooks', 'post-checkout'));
  const retry = await ensureCardClone(f.req());
  assert.ok('cwd' in retry, JSON.stringify(retry));
  assert.equal(git(retry.cwd, 'rev-parse', 'HEAD'), git(f.repo, 'rev-parse', BASE), 'the retry creates the branch afresh off the base');
  assert.equal(git(retry.cwd, 'symbolic-ref', '--short', 'HEAD'), 'fx/card-x');
  assert.equal(git(retry.cwd, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(retry.cwd, 'a.txt'), 'utf8'), 'a\n');
});

test('a killed worktree add keeps a branch that existed before it', async (t) => {
  const f = fixture(t, { submodule: false });
  git(f.repo, 'branch', 'fx/card-x', BASE);
  const got = await killAddWhenReady(f, stallingHook(f));
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.equal(fs.existsSync(f.req().dir), false);
  assert.equal(gitRaw(f.repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/fx/card-x').status, 0, 'a branch the call did not create stays');
});

test('a hook that outlives a killed worktree add leaves no tree, because the add\'s process group is killed', async (t) => {
  const f = fixture(t, { submodule: false });
  const go = path.join(f.tmp, 'late-go');
  const pidFile = path.join(f.tmp, 'late.pid');
  // A hook child that outlives the kill would rebuild the tree once `go` appears. It gives up on
  // its own after 60 s, so it cannot leak.
  const ready = stallingHook(f, `D="$PWD"\nsh -c 'end=$(($(date +%s)+60)); while [ ! -f "$2" ]; do [ "$(date +%s)" -ge "$end" ] && exit 0; sleep 0.01; done; mkdir -p "$1"; echo late > "$1/late.txt"' -- "$D" "${go}" &\necho $! > "${pidFile}"\n`);
  const latePid = () => Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(latePid(), 'SIGKILL'); } catch {} });
  const got = await killAddWhenReady(f, ready);
  assert.ok(!('cwd' in got), JSON.stringify(got));
  fs.writeFileSync(go, '');
  await until(() => { try { process.kill(latePid(), 0); return false; } catch { return true; } });
  assert.equal(fs.existsSync(f.req().dir), false, 'the hook died with git, so nothing rewrites the dir');
});

const HAS_SETSID = spawnSync('setsid', ['--version']).status === 0;
/** How long the escaped child waits for its release file. The rebuilt wait is ESCAPED_RELEASE_WAIT_MS,
 *  and the child must outlive the rollback that releases it, so its deadline is several times that wait. */
const ESCAPED_RELEASE_WAIT_MS = 60_000;
const ESCAPED_RELEASE_DEADLINE_MS = 3 * ESCAPED_RELEASE_WAIT_MS;

/** The escaped child is held until the rollback releases it. rollbackDelayMs holds the release back. */
const escapedRebuildIsHeld = async (t, { rollbackDelayMs }) => {
  const f = fixture(t, { submodule: false });
  const hook = path.join(f.repo, '.git', 'hooks', 'post-checkout');
  const marker = path.join(f.tmp, 'escaped-hook-active');
  const pidFile = path.join(f.tmp, 'escaped-hook.pid');
  const oldPath = process.env.PATH;
  const originalSetTimeout = global.setTimeout;
  let killAdd;
  let addTimeoutFired = false;
  global.setTimeout = (callback, delay, ...args) => {
    if (delay === 120_000) {
      killAdd = () => { if (!addTimeoutFired) { addTimeoutFired = true; callback(...args); } };
      return undefined;
    }
    // The escaped child keeps git's pipes open, so gitRun ends on its 2 s grace timer; run it at 50 ms.
    return originalSetTimeout(callback, delay === 2_000 ? 50 : delay, ...args);
  };
  // The escaped child writes to the checkout, raises the marker, then waits for the release
  // sentinel. After the kill it rebuilds the dir and raises the rebuilt marker. setsid puts it in
  // a separate process group, so the controlled add timeout cannot reach it.
  const release = path.join(f.tmp, 'escaped-hook-release');
  const rebuilt = path.join(f.tmp, 'escaped-hook-rebuilt');
  // The parent's deadline, as epoch seconds, so the child gives up on its own only after the window.
  const releaseDeadline = Math.floor((Date.now() + ESCAPED_RELEASE_DEADLINE_MS) / 1000);
  fs.writeFileSync(hook, `#!/bin/sh\nD="$PWD"\nsetsid sh -c 'echo x > "$1/late.txt"; : > "$2"; while [ ! -f "$3" ]; do [ "$(date +%s)" -ge "$5" ] && exit 0; sleep 0.01; done; mkdir -p "$1"; echo late > "$1/late.txt"; : > "$4"' -- "$D" "${marker}" "${release}" "${rebuilt}" "${releaseDeadline}" &\necho $! > "${pidFile}"\nsleep 30\n`, { mode: 0o755 });
  const dir = f.req().dir;
  // The rollback runs after the kill and before its check. The release lets the escaped child
  // rebuild, and the rebuild is awaited, so the check always sees what the real child built.
  const afterKilledRollback = async () => {
    await new Promise((resolve) => originalSetTimeout(resolve, rollbackDelayMs));
    fs.writeFileSync(release, '');
    await waitForFile(rebuilt, ESCAPED_RELEASE_WAIT_MS, originalSetTimeout);
  };
  const result = ensureCardClone(f.req({ addTimeoutMs: 120_000, afterKilledRollback }));
  let resultSettled = false;
  const settledResult = result.then((got) => { resultSettled = true; return got; }, (error) => { resultSettled = true; throw error; });
  settledResult.catch(() => {});
  t.after(async () => {
    if (!resultSettled) killAdd?.();
    await settledResult.catch(() => {});
    process.env.PATH = oldPath;
    global.setTimeout = originalSetTimeout;
    try { process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim()), 'SIGKILL'); } catch {}
  });
  await waitForPath(marker, settledResult, originalSetTimeout, clearTimeout);
  assert.equal(fs.existsSync(marker), true, 'escaped child has begun rewriting the worktree');
  assert.ok(killAdd, 'the controlled add timeout is armed');
  killAdd();
  const got = await settledResult;
  assert.equal(fs.existsSync(rebuilt), true, 'the real escaped child rebuilt the dir before the rollback checked it');
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.equal(got.hold, true, JSON.stringify(got));
  assert.ok(got.error.includes(dir), got.error);
};

test('a killed add is held, naming its dir, when an escaped child rebuilds that dir before the rollback check', { skip: !HAS_SETSID && 'setsid (Linux) is missing' }, (t) => escapedRebuildIsHeld(t, { rollbackDelayMs: 0 }));

/** The rollback runs this long after the kill; the check must wait for it however long it takes. */
const SLOW_ROLLBACK_MS = 1_200;
test('a killed add is still held when the rollback runs a good while after the kill', { skip: !HAS_SETSID && 'setsid (Linux) is missing' }, (t) => escapedRebuildIsHeld(t, { rollbackDelayMs: SLOW_ROLLBACK_MS }));

test('the killed-add marker wait fails promptly and closes when its operation finishes first', async (t) => {
  const f = fixture(t, { submodule: false });
  const missing = path.join(f.tmp, 'never-created-marker');
  await assert.rejects(waitForPath(missing, Promise.resolve(), global.setTimeout, clearTimeout), /operation completed before/);
});

/** Thousands of branches at HEAD, written as one packed-refs file: loose refs would be one file each. */
function packRefs(repo, names) {
  const head = git(repo, 'rev-parse', 'HEAD');
  const lines = names.map((n) => Buffer.from(`${head} ${n}\n`)).sort((a, b) => Buffer.compare(a.subarray(41), b.subarray(41)));
  fs.writeFileSync(path.join(repo, '.git', 'packed-refs'), Buffer.concat([Buffer.from('# pack-refs with: peeled fully-peeled sorted \n'), ...lines]));
}

test('a git run with large output comes back whole, not cut at the pipe buffer', async (t) => {
  const f = fixture(t, { submodule: false });
  packRefs(f.repo, Array.from({ length: 30000 }, (_, i) => `refs/heads/bulk/branch-number-${i}-padding-padding`));
  const want = spawnSync('git', ['for-each-ref'], { cwd: f.repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.trim();
  assert.ok(want.length > 1_000_000, 'fixture: over 1 MB of output');
  const got = await gitRun(f.repo, ['for-each-ref']);
  assert.equal(got.out, want);
});

test('gitRun decodes UTF-8 once, so a character split across chunks survives a large output', async (t) => {
  const f = fixture(t, { submodule: false });
  packRefs(f.repo, Array.from({ length: 20000 }, (_, i) => `refs/heads/bulk/ünï-日本語-${i}-padding`));
  const want = spawnSync('git', ['-c', 'core.quotepath=false', 'for-each-ref', '--format=%(refname)'], { cwd: f.repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.trim();
  const got = await gitRun(f.repo, ['-c', 'core.quotepath=false', 'for-each-ref', '--format=%(refname)']);
  assert.equal(got.out.includes('�'), false, 'no replacement character');
  assert.equal(got.out, want);
});

test('output past the cap is killed and reported as killed', async (t) => {
  const f = fixture(t, { submodule: false });
  const got = await gitRun(f.repo, ['for-each-ref'], 60_000, 20);
  assert.equal(got.out, null);
  assert.equal(got.killed, true);
  assert.match(got.err, /output over 20 bytes/);
});

const pipeHoldingHook = (f) => {
  const hook = path.join(f.repo, '.git', 'hooks', 'post-checkout');
  // Outside f.tmp: the fixture's own cleanup runs first and would delete the pid list before the kill reads it.
  const pidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-holder-'));
  const pidFile = path.join(pidDir, 'pids');
  fs.writeFileSync(hook, `#!/bin/sh\nprintf 'hook-output\\n'\nsleep 6 &\necho $! >> "${pidFile}"\nexit 0\n`, { mode: 0o755 });
  // Appended, not overwritten: git may run the hook more than once, and every holder must be killed.
  const cleanup = () => {
    let pids = [];
    try { pids = fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean); } catch {}
    for (const p of pids) { try { process.kill(Number(p), 'SIGKILL'); } catch {} }
    rmTree(pidDir);
  };
  return { pidFile, cleanup };
};

test('a hook holding open pipes is cut by the controlled 2 s grace timer', async (t) => {
  const f = fixture(t, { submodule: false });
  const holder = pipeHoldingHook(f);
  t.after(holder.cleanup);
  const dir = path.join(f.tmp, 'held-wt');
  const originalSetTimeout = global.setTimeout;
  let scheduledResolve;
  const scheduled = new Promise((resolve) => { scheduledResolve = resolve; });
  let graceTimer;
  global.setTimeout = (callback, delay, ...args) => {
    if (delay < 10_000) {
      graceTimer = { delay, fire: () => callback(...args) };
      scheduledResolve(graceTimer);
      return undefined;
    }
    return originalSetTimeout(callback, delay, ...args);
  };
  t.after(() => { global.setTimeout = originalSetTimeout; graceTimer?.fire(); });
  const holderPid = holder.pidFile;
  const run = gitRun(f.repo, ['worktree', 'add', '--no-track', '-b', 'held/x', dir, BASE]);
  const winner = await Promise.race([
    scheduled.then((timer) => ({ timer })),
    run.then((got) => ({ got }))
  ]);
  if ('timer' in winner) {
    assert.equal(winner.timer.delay, 2_000, 'the grace timer is exactly two seconds');
    const pid = Number(fs.readFileSync(holderPid, 'utf8').split('\n')[0]);
    assert.doesNotThrow(() => process.kill(pid, 0), 'the fixture still holds the pipes open');
    winner.timer.fire(); // advance the controlled grace clock to its 2 s deadline
  }
  const got = 'got' in winner ? winner.got : await run;
  assert.equal(got.truncated, true);
  assert.match(`${got.out}\n${got.err}`, /hook-output/);
});

function failWorktreeListAfter(marker, bin, realGit) {
  fs.mkdirSync(bin, { recursive: true });
  const wrapper = path.join(bin, 'git');
  fs.writeFileSync(wrapper, `#!/bin/sh\nif [ -f "${marker}" ] && [ "$1" = worktree ] && [ "$2" = list ]; then exit 2; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}

test('an unreadable initial worktree list fails closed before choosing a clone path', async (t) => {
  const f = fixture(t, { submodule: false });
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const oldPath = process.env.PATH;
  const bin = path.join(f.tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = list ]; then exit 2; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const got = await ensureCardClone(f.req());
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.equal(got.hold, true, JSON.stringify(got));
  assert.match(got.error, /could not read registered worktrees/);
  assert.equal(fs.existsSync(f.req().dir), false, 'no clone was created from incomplete registration data');
});

test('a successful but truncated worktree list is unknown to the clone parser', async (t) => {
  const f = fixture(t, { submodule: false });
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  // Outside f.tmp: the fixture's own cleanup runs first and would delete the pid list before the kill reads it.
  const holderDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-holder-'));
  const holderPid = path.join(holderDir, 'pids');
  const bin = path.join(f.tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = list ]; then\n  "${realGit}" "$@"\n  status=$?\n  sleep 6 &\n  echo $! >> "${holderPid}"\n  exit $status\nfi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  // The holder keeps git's pipes open past its exit, so gitRun ends on its 2 s grace timer; run that timer at 50 ms.
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback, delay === 2_000 ? 50 : delay, ...args);
  t.after(() => {
    global.setTimeout = originalSetTimeout;
    process.env.PATH = oldPath;
    // ensureCardClone lists worktrees more than once, so each run's holder is appended and all are killed.
    let pids = [];
    try { pids = fs.readFileSync(holderPid, 'utf8').split('\n').filter(Boolean); } catch {}
    for (const p of pids) { try { process.kill(Number(p), 'SIGKILL'); } catch {} }
    rmTree(holderDir);
  });
  const got = await ensureCardClone(f.req());
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.equal(got.hold, true, JSON.stringify(got));
  assert.match(got.error, /could not read registered worktrees/);
  assert.equal(fs.existsSync(f.req().dir), false, 'the apparently complete prefix was not parsed as authoritative');
});

test('an unreadable worktree list after a killed add holds its branch', async (t) => {
  const f = fixture(t, { submodule: false });
  const marker = path.join(f.tmp, 'hook-branch-exists');
  const hook = path.join(f.repo, '.git', 'hooks', 'post-checkout');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(hook, `#!/bin/sh\n"${realGit}" show-ref --verify --quiet refs/heads/fx/card-x && touch "${marker}"\nsleep 30\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = failWorktreeListAfter(marker, path.join(f.tmp, 'bin'), realGit);
  const originalSetTimeout = global.setTimeout;
  let killAdd;
  let addTimeoutFired = false;
  global.setTimeout = (callback, delay, ...args) => {
    if (delay === 120_000) {
      killAdd = () => { if (!addTimeoutFired) { addTimeoutFired = true; callback(...args); } };
      return undefined;
    }
    return originalSetTimeout(callback, delay, ...args);
  };
  const dir = path.join(f.own, 'repo-Fx');
  const result = ensureCardClone(f.req({ dir, addTimeoutMs: 120_000 }));
  let resultSettled = false;
  const settledResult = result.then((got) => { resultSettled = true; return got; }, (error) => { resultSettled = true; throw error; });
  settledResult.catch(() => {});
  t.after(async () => {
    if (!resultSettled) killAdd?.();
    await settledResult.catch(() => {});
    process.env.PATH = oldPath;
    global.setTimeout = originalSetTimeout;
  });
  await waitForPath(marker, settledResult, originalSetTimeout, clearTimeout);
  assert.equal(gitRaw(f.repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/fx/card-x').status, 0, 'the hook starts only after the fixture branch exists');
  assert.ok(killAdd, 'the add timeout is armed before the hook starts');
  killAdd();
  const got = await settledResult;
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.equal(got.hold, true, JSON.stringify(got));
  assert.match(got.error, /registration could not be checked/);
  assert.equal(gitRaw(f.repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/fx/card-x').status, 0, 'the branch remains available for recovery');
});

test('a registered worktree reached through a symlinked parent still holds the branch', async (t) => {
  const f = fixture(t, { submodule: false });
  const real = path.join(f.tmp, 'real-parent');
  const link = path.join(f.tmp, 'link-parent');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const dir = path.join(link, 'wt');
  const ghost = path.join(real, 'wt');
  // A locked registration for the same place under its real path, which prune leaves alone.
  const admin = path.join(f.repo, '.git', 'worktrees', 'ghost');
  // The slow start stands for a loaded machine: an add timeout on a real timer fires before the ghost is written.
  const ready = stallingHook(f, `sleep 1\nmkdir -p "${admin}"\necho "${ghost}/.git" > "${admin}/gitdir"\necho "ref: refs/heads/${BASE}" > "${admin}/HEAD"\necho "../.." > "${admin}/commondir"\necho x > "${admin}/locked"\n`);
  const got = await killAddWhenReady(f, ready, { dir });
  assert.ok(!('cwd' in got), JSON.stringify(got));
  assert.equal(got.hold, true, JSON.stringify(got));
  assert.equal(gitRaw(f.repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/fx/card-x').status, 0, 'the branch is kept on hold');
});
