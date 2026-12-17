'use strict';
// Card task-20261211021210-lo306w: a killed build waiting for its one retry still blocks a restart, which would drop it.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { CampBuildQueue, BuildTimeoutError, autobuildBlocker } = loadTs('src/main/campBuildQueue.ts');
const { maintenanceReasons } = loadTs('src/main/restartPending.ts');
const SETTLE = 1000;
const RETRY_MAX_WAIT = 60_000;
const notLocked = () => false;

function git(repo, ...args) { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim(); }

function fixture(t, packageTip, loadPerCore) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-blocker-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'lime/local');
  git(repo, 'commit', '--allow-empty', '-m', 'one');
  const installDir = path.join(root, 'install');
  fs.mkdirSync(installDir);
  const events = [];
  const queue = new CampBuildQueue({ repo, installDir, settleMs: SETTLE, retryMaxWaitMs: RETRY_MAX_WAIT, buildTimeoutMs: 0, loadPerCore, packageTip, log: (e) => events.push(e), mailBoss: () => {} });
  return { repo, queue, events, tip: () => git(repo, 'rev-parse', 'refs/heads/lime/local') };
}

/** A queue whose first build is killed at the bound while the box stays loaded, so the retry waits. */
async function waitingRetry(t) {
  let calls = 0;
  let load = 9;
  const f = fixture(t, async (sha) => {
    calls += 1;
    if (calls === 1) throw new BuildTimeoutError('killed at bound');
    return '/x/' + sha;
  }, () => load);
  await f.queue.poll(0);
  await f.queue.poll(SETTLE + 1);
  assert.equal(f.events.at(-1).kind, 'build-retry-scheduled');
  return { ...f, calls: () => calls, unload: () => { load = 0; } };
}

test('a retry wait is a queue blocker named waiting to retry, with sha and age', async (t) => {
  const f = await waitingRetry(t);
  assert.equal(f.queue.isBuilding(), false);
  const blocker = autobuildBlocker(f.queue, notLocked, SETTLE + 1 + 45_000);
  assert.equal(blocker.autobuild, 'queue');
  assert.equal(blocker.autobuildDetail, `${f.tip().slice(0, 8)} waiting to retry for 45s`);
  const reasons = maintenanceReasons({ mergesBy: [], ...blocker, spawning: [], wrapUp: false });
  assert.deepEqual(reasons, [`Camp's autobuild is in progress (${f.tip().slice(0, 8)} waiting to retry for 45s).`]);
});

test('the retry wait outranks a build lock held outside Camp', async (t) => {
  const f = await waitingRetry(t);
  assert.equal(autobuildBlocker(f.queue, () => true, SETTLE + 2).autobuild, 'queue');
});

test('once the retry builds, the blocker clears', async (t) => {
  const f = await waitingRetry(t);
  f.unload();
  await f.queue.poll(SETTLE + 2);
  assert.equal(f.calls(), 2);
  assert.equal(f.events.at(-1).kind, 'build-done');
  assert.deepEqual(autobuildBlocker(f.queue, notLocked, SETTLE + 3), { autobuild: null });
});

test('a new tip replaces the waiting retry, so it no longer blocks as one', async (t) => {
  const f = await waitingRetry(t);
  git(f.repo, 'commit', '--allow-empty', '-m', 'two');
  await f.queue.poll(SETTLE + 2);
  assert.equal(f.queue.retryWait(SETTLE + 3), undefined);
  assert.deepEqual(autobuildBlocker(f.queue, notLocked, SETTLE + 3), { autobuild: null });
});

test('a build in flight still reads as building, and with no queue only the lock counts', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let started;
  const entered = new Promise((r) => { started = r; });
  const f = fixture(t, async () => { started(); await gate; return '/x'; }, () => 0);
  await f.queue.poll(0);
  const running = f.queue.poll(SETTLE + 1);
  await entered;
  assert.deepEqual(autobuildBlocker(f.queue, notLocked, SETTLE + 11_001), { autobuild: 'queue', autobuildDetail: `${f.tip().slice(0, 8)} building for 11s` });
  release();
  await running;
  assert.deepEqual(autobuildBlocker(undefined, () => true), { autobuild: 'lock' });
  assert.deepEqual(autobuildBlocker(undefined, notLocked), { autobuild: null });
});

test('campMaintenanceBlockers takes its autobuild blocker from autobuildBlocker', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainStall.ts'), 'utf8');
  const body = src.slice(src.indexOf('function campMaintenanceBlockers('));
  const fn = body.slice(0, body.indexOf('\n}\n'));
  assert.match(fn, /autobuildBlocker\(campBuildQueue, \(\) => campBuildLocked\(campInstallDir\)\)/);
  assert.doesNotMatch(fn, /isBuilding\(\)/);
});
