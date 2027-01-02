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
 *
 * A git the host will not let us inspect keeps every lock, and any other agent on the machine may be running one. So
 * each test reads only its own processes (ownProcs), except the one that checks the whole host's table is the default.
 *
 * process in the table                      | path                                  | test
 * unreadable git elsewhere, own procs       | not seen: cleared by every caller     | card start, park, worker, direct
 * unreadable git, default table             | left                                  | default table
 * read in the middle of its execve          | read again, then judged               | environ, cmdline
 * command line that never settles           | left                                  | never settles
 * zombie, or no memory image                | not a git: cleared                    | zombie, memory image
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
const { readProcEntries } = loadTs('src/main/agentJobs.ts');
const { midExec } = require('../test-support/mid-exec.cjs');
const { until } = require('../test-support/wait.cjs');

/** This process and the ones a test adds: the table every test but the default-table one reads. */
const own = new Set([process.pid]);
const ownProcs = () => readProcEntries().filter((p) => own.has(p.pid));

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
  const start = (card, more = {}) => ensureCardClone({ repo, cardId: card, base: 'main', own, scratchRoots: [scratch], dir, branch: `fx/${card}`, onLock: (e) => seen.push(e), procs: ownProcs, ...more });
  const clear = (wt, waitMs = 0, procs = ownProcs) => clearOrphanLocks(wt, runGit, { waitMs, procs, onLock: (e) => seen.push(e) });
  return { tmp, repo, scratch, dir, seen, start, clear };
}

/** A real git that runs until it is killed. */
function runningGit(t, cwd, before = [], env = {}) {
  const child = spawn('git', [...before, 'cat-file', '--batch'], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'ignore', 'ignore'] });
  const ended = new Promise((resolve) => child.on('exit', resolve));
  const stop = () => { child.kill('SIGKILL'); return ended; };
  t.after(stop);
  own.add(child.pid);
  return { pid: child.pid, stop };
}

/** A card-a worktree with an orphaned index.lock. */
async function orphaned(t) {
  const f = fixture(t);
  await f.start('card-a');
  return { ...f, index: lock(gitDirOf(f.dir)) };
}

const unreadable = { skip: linuxOnly.skip || (process.getuid?.() === 0 && 'root reads every process') };

/** A live git of another repo whose cwd and environ cannot be read: a copy of git that may only be executed. */
function unreadableGit(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-locks-other-')));
  const bin = path.join(tmp, 'git');
  fs.copyFileSync(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), bin);
  fs.chmodSync(bin, 0o111);
  git(tmp, 'init', '-q', '--bare', 'other.git');
  const child = spawn(bin, ['cat-file', '--batch'], { cwd: path.join(tmp, 'other.git'), stdio: ['pipe', 'ignore', 'ignore'] });
  const ended = new Promise((resolve) => child.on('exit', resolve));
  t.after(async () => { child.kill('SIGKILL'); await ended; rmTree(tmp); });
  assert.throws(() => fs.readlinkSync(`/proc/${child.pid}/cwd`), /EACCES/);
}

/** A faked /proc is undone when the test ends, whatever it did. */
function faked(t, how) {
  const fake = midExec(how);
  t.after(fake.restore);
  return fake;
}

const actions = (f) => f.seen.map((e) => [e.action, e.path]);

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
  const hive = new HiveManager(() => f.tmp, undefined, ownProcs);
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
const holdersOf = (f) => ({ repo: f.repo, cardId: 'card-a', base: 'main', own: path.dirname(f.dir), scratchRoots: [f.scratch], dir: f.dir, liveHolder: () => null, onLock: (e) => f.seen.push(e), procs: ownProcs });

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

test('an unrelated unreadable git does not stop a card start clearing its locks', unreadable, async (t) => {
  const f = await orphaned(t);
  unreadableGit(t);
  assert.ok('cwd' in await f.start('card-a'), 'the worktree already on the card');
  const next = lock(gitDirOf(f.dir));
  const got = await f.start('card-b');
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.deepEqual(actions(f), [['cleared', f.index], ['cleared', next]]);
});

test('an unrelated unreadable git does not stop a holder\'s files being parked or discarded', unreadable, async (t) => {
  unreadableGit(t);
  for (const [how, write] of Object.entries(writers)) {
    const f = fixture(t);
    const wt = path.join(f.scratch, 'h', 'repo');
    git(f.repo, 'worktree', 'add', '-q', '-b', 'h/card-a', wt, 'main');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'edited\n');
    const index = lock(gitDirOf(wt));
    await write(f, wt);
    assert.deepEqual(actions(f), [['cleared', index]], how);
  }
});

test('an unrelated unreadable git does not stop a worker start', unreadable, async (t) => {
  const f = fixture(t);
  const hiveRoot = path.join(f.tmp, 'hive');
  fs.mkdirSync(hiveRoot);
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo: f.repo, base: 'main' }]));
  const wt = path.join(scratchRoot, 'h11', 'repo');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'h11/card-11', wt, 'main');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'edited\n');
  const index = lock(gitDirOf(wt));
  unreadableGit(t);
  const hive = new HiveManager(() => f.tmp, undefined, ownProcs);
  for (const id of ['god', 'h11', 'w11']) await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: path.join(f.tmp, id) });
  hive.writeTasks([{ id: 'card-11', title: 'T', status: 'doing', kind: 'code', project: 'TestProj', assignment: 'pool', assignee: 'w11', dependsOn: [] }]);
  await hive.workerContext(hive.registry().agents.w11, hiveRoot, false);
  assert.equal(git(f.repo, 'show', 'h11/card-11:a.txt'), 'edited');
  await hive.flushWrites();
  const rows = logRows(hive).filter((e) => String(e.kind).startsWith('worktree-lock-'));
  assert.deepEqual(rows.map((e) => [e.kind, e.path]), [['worktree-lock-cleared', index]]);
});

test('an unrelated unreadable git does not change the verdict of a scoped clear', unreadable, async (t) => {
  const f = await orphaned(t);
  unreadableGit(t);
  const held = runningGit(t, f.dir);
  await f.clear(f.dir);
  assert.deepEqual(f.seen.map((e) => [e.action, e.why]), [['left', `git process ${held.pid} is running in the worktree`]]);
  await held.stop();
  await f.clear(f.dir);
  assert.ok(!fs.existsSync(f.index));
});

test('the default process table keeps a lock for an unreadable git', unreadable, async (t) => {
  const f = await orphaned(t);
  unreadableGit(t);
  await clearOrphanLocks(f.dir, runGit, { waitMs: 0, onLock: (e) => f.seen.push(e) });
  assert.equal(f.seen[0].action, 'left');
  assert.match(f.seen[0].why, /^git process \d+ cannot be inspected$/);
  assert.ok(fs.existsSync(f.index));
});

test('an environ read mid-exec is judged on the settled read', linuxOnly, async (t) => {
  const f = await orphaned(t);
  const running = runningGit(t, f.tmp, [], { GIT_DIR: gitDirOf(f.dir) });
  const fake = faked(t, { pids: [running.pid], reads: 1 });
  await f.clear(f.dir);
  assert.deepEqual(f.seen.map((e) => [e.action, e.why]), [['left', `git process ${running.pid} is running in the worktree`]]);
  assert.equal(fake.reads(running.pid), 2);
});

test('a cmdline read mid-exec is judged on the settled read', linuxOnly, async (t) => {
  const f = await orphaned(t);
  const running = runningGit(t, f.dir);
  faked(t, { pids: [running.pid], reads: 1 });
  await f.clear(f.dir);
  assert.deepEqual(f.seen.map((e) => [e.action, e.why]), [['left', `git process ${running.pid} is running in the worktree`]]);
});

test('a cmdline that never settles keeps the lock', linuxOnly, async (t) => {
  const f = await orphaned(t);
  const running = runningGit(t, f.dir);
  faked(t, { pids: [running.pid], pause: 'none' });
  await f.clear(f.dir);
  assert.deepEqual(f.seen.map((e) => [e.action, e.why]), [['left', `process ${running.pid} cannot be inspected`]]);
});

test('a zombie does not keep an orphan lock', linuxOnly, async (t) => {
  const f = await orphaned(t);
  // The shell becomes a cat, which never waits for the child the shell left it.
  const holder = spawn('sh', ['-c', 'cat <&3 >/dev/null & echo $!; exec cat'], { stdio: ['pipe', 'pipe', 'ignore', 'pipe'] });
  const ended = new Promise((resolve) => holder.on('exit', resolve));
  t.after(() => { holder.kill('SIGKILL'); return ended; });
  let out = '';
  holder.stdout.on('data', (d) => { out += d; });
  holder.stdin.write('up\n');
  await until(() => out.includes('up\n'), 'the shell to become the cat');
  const child = Number(out.split('\n')[0]);
  own.add(holder.pid).add(child);
  process.kill(child, 'SIGKILL');
  await until(() => /\) Z /.test(fs.readFileSync(`/proc/${child}/stat`, 'utf8')), 'a zombie');
  await f.clear(f.dir);
  holder.stdio[3].destroy();
  assert.deepEqual(actions(f), [['cleared', f.index]]);
});

test('an empty command line with no memory image does not keep an orphan lock', linuxOnly, async (t) => {
  const f = await orphaned(t);
  const running = runningGit(t, f.dir);
  const fake = faked(t, { pids: [running.pid], stat: { vsize: '0' }, pause: 'none' });
  await f.clear(f.dir);
  assert.deepEqual(actions(f), [['cleared', f.index]]);
  assert.ok(fake.reads(running.pid, 'cmdline') >= 2, 'read again before it was judged');
});
