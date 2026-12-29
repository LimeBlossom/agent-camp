'use strict';

/**
 * A git killed with its session (or by a crash or reboot) leaves index.lock or HEAD.lock in its worktree's git dir, and
 * every later commit there fails. A card start clears them; a lock something live may still need stays.
 *
 * lock in the card's worktree              | path                                  | test
 * orphaned, same worker                    | cleared, a commit works               | 1
 * orphaned, worktree switched to a card    | cleared before the switch             | 2
 * orphaned, dead holder's worktree         | cleared, logged, files parked         | 3, 10
 * git running in the worktree              | left with the reason, cleared after   | 4
 * git names the worktree from elsewhere    | left                                  | 5
 * open in a live process                   | left                                  | 6
 * session's git still ending               | waits for it, then cleared            | 7
 * older than the boot                      | cleared whatever runs                 | 8
 * main checkout, other worktree, ref locks | untouched                             | 9
 * orphaned, dead holder on another branch  | cleared, files parked or discarded    | 10
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logRows } = require('../test-support/hive-log.cjs');

const scratchRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-locks-scratch-')));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
test.after(() => rmTree(scratchRoot));
const { HiveManager } = loadTs('src/main/hive.ts');
const { ensureCardClone, gitRun } = loadTs('src/main/cardClone.ts');
const { clearOrphanLocks } = loadTs('src/main/worktreeLocks.ts');
const { applyAnswer, parkHolders } = loadTs('src/main/cardPark.ts');
const { dirtyHash } = loadTs('src/main/cardClone.ts');

const linuxOnly = { skip: process.platform === 'linux' ? false : 'holders are read from /proc' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const runGit = async (cwd, args) => (await gitRun(cwd, args)).out;
const gitDirOf = (wt) => fs.realpathSync(git(wt, 'rev-parse', '--absolute-git-dir'));
const commitFile = (cwd, name, text) => {
  fs.writeFileSync(path.join(cwd, name), text);
  git(cwd, 'add', name);
  git(cwd, 'commit', '-q', '-m', `add ${name}`);
};
const lock = (gitDir, name = 'index.lock', text = '') => {
  const p = path.join(gitDir, name);
  fs.writeFileSync(p, text);
  return p;
};

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-locks-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commitFile(repo, 'a.txt', 'one\n');
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const dir = path.join(own, 'repo-x');
  const seen = [];
  const start = (card, more = {}) => ensureCardClone({ repo, cardId: card, base: 'main', own, scratchRoots: [scratch], dir, branch: `fx/${card}`, onLock: (e) => seen.push(e), ...more });
  const clear = (wt, waitMs = 0) => clearOrphanLocks(wt, runGit, { waitMs, onLock: (e) => seen.push(e) });
  return { tmp, repo, scratch, dir, seen, start, clear };
}

/** A real git that runs until it is killed. */
function runningGit(t, cwd, before = [], env = {}) {
  const child = spawn('git', [...before, 'cat-file', '--batch'], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'ignore', 'ignore'] });
  const ended = new Promise((resolve) => child.on('exit', resolve));
  const stop = () => { child.kill('SIGKILL'); return ended; };
  t.after(stop);
  return { pid: child.pid, stop };
}

test('1: the next start on a worktree clears its orphaned locks and can commit', linuxOnly, async (t) => {
  const f = fixture(t);
  assert.ok('cwd' in await f.start('card-a'));
  const gitDir = gitDirOf(f.dir);
  const index = lock(gitDir, 'index.lock', 'part');
  const head = lock(gitDir, 'HEAD.lock');
  assert.throws(() => commitFile(f.dir, 'b.txt', 'two\n'), /index\.lock/);
  const got = await f.start('card-a');
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.deepEqual(f.seen.map((e) => [e.action, e.path, e.size]), [['cleared', index, 4], ['cleared', head, 0]]);
  assert.ok(f.seen.every((e) => Number.isInteger(e.ageMs) && e.ageMs >= 0));
  commitFile(f.dir, 'b.txt', 'two\n');
});

test('2: an orphaned lock does not stop the worktree from switching to the next card', linuxOnly, async (t) => {
  const f = fixture(t);
  await f.start('card-a');
  lock(gitDirOf(f.dir));
  const got = await f.start('card-b');
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(git(f.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-b');
});

test('3: a dead holder\'s lock is cleared and logged, and its files are parked for the next worker', linuxOnly, async (t) => {
  const f = fixture(t);
  const hiveRoot = path.join(f.tmp, 'hive');
  fs.mkdirSync(hiveRoot);
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo: f.repo, base: 'main' }]));
  const wt = path.join(scratchRoot, 'h3', 'repo');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'h3/card-3', wt, 'main');
  commitFile(wt, 'work.txt', 'work\n');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'edited\n');
  const index = lock(gitDirOf(wt));
  const hive = new HiveManager(() => f.tmp);
  for (const id of ['god', 'h3', 'w3']) await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: path.join(f.tmp, id) });
  hive.writeTasks([{ id: 'card-3', title: 'T', status: 'doing', kind: 'code', project: 'TestProj', assignment: 'pool', assignee: 'w3', dependsOn: [] }]);
  const ctx = await hive.workerContext(hive.registry().agents.w3, hiveRoot, false);
  commitFile(ctx.cwd, 'next.txt', 'next\n');
  assert.equal(git(f.repo, 'show', 'h3/card-3:a.txt'), 'edited', 'the lock did not stop the park');
  await hive.flushWrites();
  const rows = logRows(hive).filter((e) => String(e.kind).startsWith('worktree-lock-'));
  assert.deepEqual(rows.map((e) => [e.kind, e.agentId, e.card, e.path, e.size]), [['worktree-lock-cleared', 'w3', 'card-3', index, 0]]);
  assert.equal(typeof rows[0].ageMs, 'number');
});

test('4: a lock stays while a git process runs in the worktree, and goes once that has ended', linuxOnly, async (t) => {
  const f = fixture(t);
  await f.start('card-a');
  const index = lock(gitDirOf(f.dir));
  const running = runningGit(t, f.dir);
  await f.clear(f.dir);
  assert.ok(fs.existsSync(index));
  assert.deepEqual(f.seen.map((e) => e.action), ['left']);
  assert.match(f.seen[0].why, new RegExp(`git process ${running.pid} `));
  await running.stop();
  await f.clear(f.dir);
  assert.ok(!fs.existsSync(index));
});

test('5: a git started elsewhere that names the worktree\'s git dir keeps the lock; one in another worktree does not', linuxOnly, async (t) => {
  const f = fixture(t);
  await f.start('card-a');
  const gitDir = gitDirOf(f.dir);
  const index = lock(gitDir);
  for (const [before, env] of [[[`--git-dir=${gitDir}`], {}], [[], { GIT_DIR: gitDir }]]) {
    const running = runningGit(t, f.tmp, before, env);
    await f.clear(f.dir);
    assert.ok(fs.existsSync(index), JSON.stringify(before));
    await running.stop();
  }
  // A longer name with this worktree's path as its prefix is another worktree.
  const other = `${f.dir}2`;
  git(f.repo, 'worktree', 'add', '-q', '-b', 'other', other, 'main');
  runningGit(t, other);
  await f.clear(f.dir);
  assert.ok(!fs.existsSync(index));
});

test('6: a lock some live process has open stays', linuxOnly, async (t) => {
  const f = fixture(t);
  await f.start('card-a');
  const index = lock(gitDirOf(f.dir));
  const fd = fs.openSync(index, 'r');
  try { await f.clear(f.dir); } finally { fs.closeSync(fd); }
  assert.ok(fs.existsSync(index));
  assert.match(f.seen[0].why, new RegExp(`process ${process.pid} has it open`));
});

test('7: a session\'s git that is still ending is waited for', linuxOnly, async (t) => {
  const f = fixture(t);
  await f.start('card-a');
  const index = lock(gitDirOf(f.dir));
  const running = runningGit(t, f.dir);
  // Longer than any test run: only the end of the process can finish this.
  const cleared = f.clear(f.dir, 3_600_000);
  await running.stop();
  await cleared;
  assert.ok(!fs.existsSync(index));
  assert.deepEqual(f.seen.map((e) => e.action), ['cleared']);
});

test('8: a lock older than the boot is orphaned whatever runs in the worktree now', async (t) => {
  const f = fixture(t);
  await f.start('card-a');
  const index = lock(gitDirOf(f.dir));
  const beforeBoot = Date.now() / 1000 - os.uptime() - 3600;
  fs.utimesSync(index, beforeBoot, beforeBoot);
  runningGit(t, f.dir);
  await f.clear(f.dir);
  assert.ok(!fs.existsSync(index));
  assert.match(f.seen[0].why, /last boot/);
});

test('9: the main checkout\'s lock, another worktree\'s and the shared ref locks are never touched', linuxOnly, async (t) => {
  const f = fixture(t);
  await f.start('card-a');
  const other = path.join(f.tmp, 'other');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'other', other, 'main');
  const common = path.join(f.repo, '.git');
  const kept = [lock(common), lock(common, 'HEAD.lock'), lock(common, 'packed-refs.lock'), lock(path.join(common, 'refs', 'heads'), 'main.lock'), lock(gitDirOf(other))];
  const mine = lock(gitDirOf(f.dir));
  await f.clear(f.dir);
  await f.clear(f.repo);
  fs.mkdirSync(path.join(other, 'sub'));
  await f.clear(path.join(other, 'sub'));
  assert.ok(!fs.existsSync(mine));
  assert.deepEqual(kept.filter((p) => !fs.existsSync(p)), []);
  assert.deepEqual(f.seen.map((e) => e.path), [mine]);
});

/** The request a card start parks or discards with, before the card's branch is picked. */
const holdersOf = (f) => ({ repo: f.repo, cardId: 'card-a', base: 'main', own: path.dirname(f.dir), scratchRoots: [f.scratch], dir: f.dir, liveHolder: () => null, onLock: (e) => f.seen.push(e) });

const writers = {
  parked: async (f, wt) => {
    const { parked, failed } = await parkHolders(holdersOf(f));
    assert.deepEqual([parked.map((p) => [p.holder, p.count]), [...failed]], [[['h', 1]], []]);
    assert.equal(git(f.repo, 'show', 'h/card-a:a.txt'), 'edited');
  },
  discarded: async (f, wt) => {
    const asked = { holder: 'h', path: wt, branch: 'h/card-a', head: git(wt, 'rev-parse', 'HEAD'), hash: await dirtyHash(wt) };
    const got = await applyAnswer(holdersOf(f), asked, 'discard');
    assert.ok(got.discarded, JSON.stringify(got));
    assert.equal(git(f.repo, 'show', `${got.discarded.ref}:a.txt`), 'edited');
  }
};

for (const [how, write] of Object.entries(writers)) {
  test(`10: a dead holder's lock does not stop its files from being ${how}`, linuxOnly, async (t) => {
    const f = fixture(t);
    const wt = path.join(f.scratch, 'h', 'repo');
    git(f.repo, 'worktree', 'add', '-q', '-b', 'h/card-a', wt, 'main');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'edited\n');
    const index = lock(gitDirOf(wt));
    await write(f, wt);
    assert.equal(git(wt, 'status', '--porcelain'), '');
    assert.deepEqual(f.seen.map((e) => [e.action, e.path]), [['cleared', index]]);
  });
}
