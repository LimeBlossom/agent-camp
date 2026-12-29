'use strict';

// The Unity cache step also covers checkouts CLI sessions keep outside the scratch root
// (~/.cache/session-worktrees by default). Those sessions are in no registry, so only
// processes and the idle clock say they are in use.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { git, put, age, ageWorktree, fixture, DAY } = require('../test-support/scratch-reclaim-fixture.cjs');

const tmpSweep = loadTs('src/main/tmpWorktreeSweep.ts');
const { reclaimUnityCaches, unityCacheRoots } = loadTs('src/main/scratchReclaim.ts');
const { scanForStandup } = loadTs('src/main/standupScan.ts');

const HOUR = DAY / 24;
const IDLE_DAYS = 2;
const HOME = path.resolve('/home/someone');
const DEFAULT_ROOT = path.join(HOME, '.cache', 'session-worktrees');

/** A Unity worktree of the fixture repo in `root`, idle IDLE_DAYS, with its three caches. */
function sessionTree(root, f, name) {
  fs.mkdirSync(root, { recursive: true });
  const p = path.join(root, name);
  git(f.repo, 'worktree', 'add', '-q', '-b', `session/${name}`, p);
  put(p, 'Assets/a.cs');
  put(p, 'ProjectSettings/ProjectSettings.asset', 'PlayerSettings:\n  productName: Game\n');
  git(p, 'add', 'Assets', 'ProjectSettings');
  git(p, 'commit', '-qm', 'unity');
  put(p, 'Library/big.bin', 'x'.repeat(4096));
  put(p, 'Library/ArtifactDB');
  put(p, 'Temp/t.bin');
  put(p, 'obj/o.bin');
  age(p, IDLE_DAYS);
  ageWorktree(p, IDLE_DAYS);
  return p;
}

/** A clock a day ahead: the commit made just now counts as idle. */
const options = (f, extraRoots) => ({
  scratchRoot: f.scratch, extraRoots, hiveRoot: path.join(f.scratch, 'no-hive'),
  agents: [], cited: [], dryRun: false, nowMs: Date.now() + DAY, log: () => {}
});
const has = (p, name) => fs.existsSync(path.join(p, name));

/** A process that lives until the test ends. */
function live(t, args, cwd) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], { cwd, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
}

test('an idle session worktree outside the scratch root loses its caches, and its uncommitted work stays', async (t) => {
  const f = fixture(t);
  const root = path.join(f.root, 'sessions');
  const p = sessionTree(root, f, 'idle');
  put(p, 'Assets/wip.cs', 'uncommitted\n');
  put(p, 'Assets/a.cs', 'edited\n');
  const report = await reclaimUnityCaches(options(f, [root]));
  assert.deepEqual(report.caches.map((c) => [c.path, c.owner]), [[p, 'idle']]);
  for (const d of ['Library', 'Temp', 'obj']) assert.equal(has(p, d), false, `${d} deleted`);
  assert.equal(fs.readFileSync(path.join(p, 'Assets', 'wip.cs'), 'utf8'), 'uncommitted\n');
  assert.equal(fs.readFileSync(path.join(p, 'Assets', 'a.cs'), 'utf8'), 'edited\n');
});

test('a session worktree with a live process in it or naming it keeps its caches', { skip: process.platform !== 'linux' }, async (t) => {
  const f = fixture(t);
  const root = path.join(f.root, 'sessions');
  const inside = sessionTree(root, f, 'inside');
  const named = sessionTree(root, f, 'named');
  const free = sessionTree(root, f, 'free');
  live(t, [], path.join(inside, 'Assets'));
  live(t, ['--', '-projectPath', named], f.root);
  const report = await reclaimUnityCaches(options(f, [root]));
  assert.deepEqual(report.caches.map((c) => c.path), [free]);
  assert.ok(has(inside, 'Library') && has(named, 'Library'));
});

test('a session worktree with a recent Unity run keeps its caches', async (t) => {
  const f = fixture(t);
  const root = path.join(f.root, 'sessions');
  const p = sessionTree(root, f, 'ran');
  const quiet = sessionTree(root, f, 'quiet');
  const o = options(f, [root]);
  const ran = new Date(o.nowMs - HOUR);
  fs.utimesSync(path.join(p, 'Library', 'ArtifactDB'), ran, ran);
  assert.deepEqual((await reclaimUnityCaches(o)).caches.map((c) => c.path), [quiet]);
  assert.ok(has(p, 'Library'));
});

test('a checkout reachable from the scratch root and an extra root is listed once', async (t) => {
  const f = fixture(t);
  const p = sessionTree(path.join(f.scratch, 'w9', 'sessions'), f, 'twice');
  const report = await reclaimUnityCaches({ ...options(f, [path.dirname(p)]), dryRun: true });
  assert.deepEqual(report.caches.map((c) => c.path), [p]);
});

test('unityCacheRoots defaults to ~/.cache/session-worktrees, takes a list, and refuses bad values', () => {
  assert.deepEqual(unityCacheRoots(undefined, HOME), [DEFAULT_ROOT]);
  assert.deepEqual(unityCacheRoots(['~/a', path.resolve('/srv/b')], HOME), [path.join(HOME, 'a'), path.resolve('/srv/b')]);
  assert.deepEqual(unityCacheRoots([], HOME), [], 'an empty list turns it off');
  const bad = ['x', 7, null, {}, [1], [''], ['relative/dir'], ['/'], ['~'], [HOME], [path.dirname(HOME)], ['~/a', 'b']];
  for (const value of bad) assert.deepEqual(unityCacheRoots(value, HOME), [DEFAULT_ROOT], JSON.stringify(value));
});

test('the standup clears a session worktree and reports the idle merged ones of a repo it does not otherwise scan', async (t) => {
  const f = fixture(t);
  const home = path.join(f.root, 'home');
  const root = path.join(home, '.cache', 'session-worktrees');
  const busy = sessionTree(root, f, 'unmerged');
  // Committed and checked out long before the finished wait, and already in master.
  const merged = path.join(root, 'merged');
  const before = process.env.GIT_COMMITTER_DATE;
  process.env.GIT_COMMITTER_DATE = new Date(Date.now() - IDLE_DAYS * DAY).toISOString();
  git(f.repo, 'commit', '-q', '--allow-empty', '-m', 'old');
  if (before === undefined) delete process.env.GIT_COMMITTER_DATE; else process.env.GIT_COMMITTER_DATE = before;
  git(f.repo, 'push', '-q', 'origin', 'master');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'session/merged', merged);
  age(merged, IDLE_DAYS);
  ageWorktree(merged, IDLE_DAYS);
  const hiveRoot = path.join(f.root, 'hive');
  put(hiveRoot, 'registry.json', JSON.stringify({ agents: {} }));
  put(hiveRoot, 'tasks.json', JSON.stringify({ tasks: [] }));
  const realSweep = tmpSweep.sweepTmpWorktrees;
  tmpSweep.sweepTmpWorktrees = () => {};
  t.after(() => { tmpSweep.sweepTmpWorktrees = realSweep; });
  // A second checkout at that old commit holds a Library, so the cache step has one to clear.
  const idle = path.join(root, 'merged-unity');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'session/merged-unity', idle);
  put(idle, 'Assets/.keep', '');
  put(idle, 'ProjectSettings/.keep', '');
  put(idle, 'Library/big.bin');
  age(idle, IDLE_DAYS);
  ageWorktree(idle, IDLE_DAYS);

  const result = await scanForStandup({ hiveRoot, registeredRepos: [], scratchRoot: f.scratch, home, strayDirs: [] }, () => {});
  assert.match(result.head ?? '', /Reclaimed Unity caches in 1 idle worktree/);
  const full = fs.readFileSync(path.join(hiveRoot, 'session-worktrees.md'), 'utf8');
  assert.match(full, /\[session\/merged\][^\n]*worktree remove/);
  assert.match(result.leftovers ?? '', /^Session worktrees: \d+ safe to remove/m);
  assert.ok(fs.existsSync(merged), 'reported, not removed');
  assert.ok(has(busy, 'Library'), 'a commit made just now keeps its Library');
});

test('ten session worktrees give the sweep report one line, and the file names each with its remove command', async (t) => {
  const f = fixture(t);
  const home = path.join(f.root, 'home');
  const root = path.join(home, '.cache', 'session-worktrees');
  const hiveRoot = path.join(f.root, 'hive');
  put(hiveRoot, 'registry.json', JSON.stringify({ agents: {} }));
  put(hiveRoot, 'tasks.json', JSON.stringify({ tasks: [] }));
  const before = process.env.GIT_COMMITTER_DATE;
  process.env.GIT_COMMITTER_DATE = new Date(Date.now() - IDLE_DAYS * DAY).toISOString();
  git(f.repo, 'commit', '-q', '--allow-empty', '-m', 'old');
  if (before === undefined) delete process.env.GIT_COMMITTER_DATE; else process.env.GIT_COMMITTER_DATE = before;
  git(f.repo, 'push', '-q', 'origin', 'master');
  const names = Array.from({ length: 10 }, (_, i) => `done-${i}`);
  for (const name of names) {
    const p = path.join(root, name);
    git(f.repo, 'worktree', 'add', '-q', '-b', `session/${name}`, p);
    // The last one holds an ignored file that is not a cache, so it needs an audit.
    if (name === 'done-9') put(p, 'keys.secret');
    age(p, IDLE_DAYS);
    ageWorktree(p, IDLE_DAYS);
  }
  const realSweep = tmpSweep.sweepTmpWorktrees;
  tmpSweep.sweepTmpWorktrees = () => {};
  t.after(() => { tmpSweep.sweepTmpWorktrees = realSweep; });

  const result = await scanForStandup({ hiveRoot, registeredRepos: [], scratchRoot: f.scratch, home, strayDirs: [] }, () => {});
  const report = [result.head, result.leftovers].filter(Boolean).join('\n');
  const lines = report.split('\n').filter((l) => /session/i.test(l));
  assert.equal(lines.length, 1, report);
  assert.match(lines[0], /^Session worktrees: 9 safe to remove, 1 needs audit, \d+\.\d GB .*session-worktrees\.md/);
  assert.equal(result.cleanup, true);
  const full = fs.readFileSync(path.join(hiveRoot, 'session-worktrees.md'), 'utf8');
  for (const name of names.slice(0, 9)) assert.match(full, new RegExp(`worktree remove [^\\n]*${name}\\\``), name);
  assert.match(full, /done-9[^\n]*needs audit/);
});
