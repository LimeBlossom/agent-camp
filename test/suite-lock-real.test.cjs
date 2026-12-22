'use strict';

require('../test-support/fixture-identity.cjs');

// Card camp-gate-suite-load-isolation: one host-wide lock (flock on a fixed file) so two full suites never overlap,
// whichever process starts them: the merge gate or tools/run-suite.cjs.
// Integration half: the real flock(1), real process kills and the real gate (the unit half is suite-lock.test.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { ownerWatchSource, ownerWaitShell } = require('../test-support/owner-watch.cjs');

const { acquireSuiteLock, suiteLockFile } = loadTs('src/main/suiteLock.ts');
const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');
const SHORT_WAIT_MS = 300;
const LONG_WAIT_MS = 15000;
const STEP_MS = 25;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what) {
  for (let t = 0; t < LONG_WAIT_MS; t += STEP_MS) { if (pred()) return; await sleep(STEP_MS); }
  assert.fail(what);
}
// Kernel view of the lock: count of processes blocked behind the holder of this file's flock (a "->" row in /proc/locks).
// A blocked waiter is the observable fact "the gate is waiting", so no fixed sleep has to stand in for it.
function lockWaiters(file) {
  const ino = fs.statSync(file).ino;
  return fs.readFileSync('/proc/locks', 'utf8').split('\n').filter((l) => l.includes('->') && l.includes('FLOCK') && new RegExp(':' + ino + ' ').test(l)).length;
}
const LATE_TAKER_MS = 500;
function lockFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-lock-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'suite.lock');
  return { dir, file, env: { CAMP_SUITE_LOCK: file } };
}

test('a taker that queues late still gets a real wait: the test waits on the queue, not a sleep', async (t) => {
  // Models a slow gate setup: the taker only reaches the lock well after the test started waiting.
  // A fixed sleep before release would let the holder go first; the queue wait cannot.
  const { env, file } = lockFixture(t);
  const first = await acquireSuiteLock({ env });
  let second = null;
  const waiting = sleep(LATE_TAKER_MS).then(() => acquireSuiteLock({ env, waitMs: LONG_WAIT_MS })).then((lock) => { second = lock; });
  await until(() => lockWaiters(file) > 0, 'the late taker never queued on the lock');
  assert.equal(second, null, 'the late taker is still waiting');
  first.release();
  await waiting;
  assert.equal(second.held, true);
  second.release();
});

test('the second taker waits until the first releases, and release is safe to call twice', async (t) => {
  const { env, file } = lockFixture(t);
  const first = await acquireSuiteLock({ env });
  assert.equal(first.held, true);
  assert.ok(fs.existsSync(file), 'the lock file is created when missing');
  let second = null;
  const waiting = acquireSuiteLock({ env, waitMs: LONG_WAIT_MS }).then((lock) => { second = lock; });
  await until(() => lockWaiters(file) > 0, 'the second taker never queued on the lock');
  assert.equal(second, null, 'the second taker is still waiting');
  first.release();
  first.release();
  await waiting;
  assert.equal(second.held, true);
  assert.ok(second.waitedMs >= 0, 'waitedMs is reported: ' + second.waitedMs);
  second.release();
});

test('a wait past its bound fails open: the taker runs without the lock and says so', async (t) => {
  const { env } = lockFixture(t);
  const first = await acquireSuiteLock({ env });
  const second = await acquireSuiteLock({ env, waitMs: SHORT_WAIT_MS });
  assert.equal(second.held, false);
  assert.ok(second.waitedMs >= SHORT_WAIT_MS - STEP_MS, String(second.waitedMs));
  second.release();
  first.release();
  const third = await acquireSuiteLock({ env, waitMs: LONG_WAIT_MS });
  assert.equal(third.held, true, 'the timed-out taker left nothing queued on the lock');
  third.release();
});

test('a plain flock(1) holder in another process group blocks the taker, and its SIGKILL frees the lock', async (t) => {
  const { env, file } = lockFixture(t);
  fs.writeFileSync(file, '');
  const holder = spawn('flock', ['-x', file, 'sh', '-c', `echo held; ${ownerWaitShell()}`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { process.kill(-holder.pid, 'SIGKILL'); } catch { /* gone */ } });
  let out = '';
  holder.stdout.on('data', (chunk) => { out += chunk; });
  await until(() => out.includes('held'), 'flock holder never took the lock');
  const blocked = await acquireSuiteLock({ env, waitMs: SHORT_WAIT_MS });
  assert.equal(blocked.held, false);
  blocked.release();
  process.kill(-holder.pid, 'SIGKILL');
  const freed = await acquireSuiteLock({ env, waitMs: LONG_WAIT_MS });
  assert.equal(freed.held, true);
  freed.release();
});

test('a holder process that is SIGKILLed frees the lock without a release', async (t) => {
  const { env, dir } = lockFixture(t);
  const script = path.join(dir, 'hold.cjs');
  fs.writeFileSync(script, `
const loadTs = require(${JSON.stringify(path.join(__dirname, '..', 'test-support', 'load-ts.cjs'))});
const { acquireSuiteLock } = loadTs('src/main/suiteLock.ts');
acquireSuiteLock({ env: process.env }).then((lock) => { console.log(lock.held ? 'held' : 'not held'); ${ownerWatchSource()} });
`);
  const holder = spawn(process.execPath, [script], { env: { ...process.env, ...env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch { /* gone */ } });
  let out = '';
  holder.stdout.on('data', (chunk) => { out += chunk; });
  await until(() => out.includes('held'), 'holder process never reported');
  assert.equal(out.trim(), 'held');
  const blocked = await acquireSuiteLock({ env, waitMs: SHORT_WAIT_MS });
  assert.equal(blocked.held, false);
  blocked.release();
  holder.kill('SIGKILL');
  const freed = await acquireSuiteLock({ env, waitMs: LONG_WAIT_MS });
  assert.equal(freed.held, true);
  freed.release();
});

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

test('real gate: the suite does not start while another suite holds the host lock, runs once it is free, and frees it after', async (t) => {
  clearBaselineRuns();
  const { env, dir, file } = lockFixture(t);
  const repo = path.join(dir, 'repo');
  const marks = path.join(dir, 'marks');
  git('init', '-q', '-b', 'lime/local', repo);
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'test', 'green.test.cjs'), `require('node:test')('green', () => { require('node:fs').appendFileSync(${JSON.stringify(marks)}, 'ran\\n'); });\n`);
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'suite');
  const head = git('-C', repo, 'rev-parse', 'HEAD');
  const before = process.env.CAMP_SUITE_LOCK;
  process.env.CAMP_SUITE_LOCK = file;
  t.after(() => { if (before === undefined) delete process.env.CAMP_SUITE_LOCK; else process.env.CAMP_SUITE_LOCK = before; });
  const other = await acquireSuiteLock({ env });
  let setUp = false;
  const locks = [];
  const job = runCampMergeSuite({ repo, candidate: head, base: head }, { onSnapshotSetup: () => { setUp = true; }, onSuiteLock: (info) => locks.push(info) });
  await until(() => setUp, 'the snapshot was never set up');
  await until(() => lockWaiters(file) > 0, 'the gate never queued on the host lock');
  assert.equal(fs.existsSync(marks), false, 'no test ran while the lock was held elsewhere');
  other.release();
  const result = await job;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.readFileSync(marks, 'utf8'), 'ran\n');
  assert.equal(locks.length, 1, 'the gate reported its one lock take');
  assert.equal(locks[0].held, true);
  assert.ok(locks[0].waitedMs >= 0, 'the gate reported its wait: ' + locks[0].waitedMs);
  const after = await acquireSuiteLock({ env, waitMs: LONG_WAIT_MS });
  assert.equal(after.held, true, 'the gate released the lock when its suite ended');
  after.release();
});
