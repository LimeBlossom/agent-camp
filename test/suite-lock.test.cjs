'use strict';

// Card camp-gate-suite-load-isolation: one host-wide lock (flock on a fixed file) so two full suites never overlap,
// whichever process starts them: the merge gate or tools/run-suite.cjs.
// Unit half: the lock logic against a fake flock kernel and a fake clock. The real flock(1), process kills and the real
// gate are in suite-lock-real.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');

const { acquireSuiteLock, suiteLockFile } = loadTs('src/main/suiteLock.ts');
const flush = () => new Promise((r) => setImmediate(r));

/** A kernel that grants each file's lock to one helper at a time, in order, like flock(1) -x file cat. */
function fakeHost() {
  const held = new Map();
  const waiting = new Map();
  const ensured = [];
  let nowMs = 0;
  const timers = [];
  const grant = (file) => {
    const next = (waiting.get(file) || []).shift();
    if (!next) { held.delete(file); return; }
    held.set(file, next);
    next.granted = true;
    if (next.wrote) queueMicrotask(() => next.stdout.emit('data', 'held\n'));
  };
  const drop = (helper) => {
    if (helper.dead) return;
    helper.dead = true;
    const q = waiting.get(helper.file) || [];
    const i = q.indexOf(helper);
    if (i >= 0) q.splice(i, 1);
    if (held.get(helper.file) === helper) grant(helper.file);
  };
  const spawnHelper = (file) => {
    const helper = new EventEmitter();
    Object.assign(helper, { file, granted: false, wrote: false, dead: false, unref: () => undefined, kill: () => drop(helper) });
    helper.stdin = Object.assign(new EventEmitter(), {
      write: () => { helper.wrote = true; if (helper.granted) queueMicrotask(() => helper.stdout.emit('data', 'held\n')); return true; },
      destroy: () => drop(helper), unref: () => undefined
    });
    helper.stdout = Object.assign(new EventEmitter(), { destroy: () => undefined, unref: () => undefined });
    if (!held.has(file)) { held.set(file, helper); helper.granted = true; } else { if (!waiting.has(file)) waiting.set(file, []); waiting.get(file).push(helper); }
    return helper;
  };
  const deps = {
    spawnHelper, ensureFile: (file) => { ensured.push(file); },
    now: () => nowMs,
    setTimer: (fn, ms) => { const t = { at: nowMs + ms, fn, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.live = false; }
  };
  const advance = (ms) => {
    nowMs += ms;
    for (const t of timers) if (t.live && t.at <= nowMs) { t.live = false; t.fn(); }
  };
  return { deps, advance, ensured, queued: (file) => (waiting.get(file) || []).length, heldBy: (file) => held.get(file) };
}
const FILE = '/fake/suite.lock';
const take = (host, extra = {}) => acquireSuiteLock({ env: { CAMP_SUITE_LOCK: FILE }, deps: host.deps, ...extra });

test('the lock file comes from CAMP_SUITE_LOCK, is off inside a test run unless named, and defaults to one file under the home folder', () => {
  const os = require('node:os');
  const path = require('node:path');
  assert.equal(suiteLockFile({ CAMP_SUITE_LOCK: '/x/suite.lock' }), '/x/suite.lock');
  assert.equal(suiteLockFile({ CAMP_SUITE_LOCK: '/x/suite.lock', NODE_TEST_CONTEXT: 'child-v8' }), '/x/suite.lock');
  assert.equal(suiteLockFile({ NODE_TEST_CONTEXT: 'child-v8' }), null, 'a suite nested in a test never waits on the host lock');
  assert.equal(suiteLockFile({ CAMP_SUITE_LOCK: 'off' }), null);
  const fixed = suiteLockFile({});
  assert.ok(fixed.startsWith(os.homedir() + path.sep), fixed);
  assert.equal(suiteLockFile({ TMPDIR: '/elsewhere' }), fixed, 'the default does not follow the per-run TMPDIR');
  assert.equal(suiteLockFile({ HOME: '/h' }), path.join('/h', '.cache', 'camp-suite.lock'), 'the home is the one in the env given');
});

test('a disabled lock resolves at once, not held', async () => {
  const host = fakeHost();
  const lock = await acquireSuiteLock({ env: { CAMP_SUITE_LOCK: 'off' }, deps: host.deps });
  assert.equal(lock.held, false);
  assert.equal(lock.waitedMs, 0);
  assert.deepEqual(host.ensured, [], 'a disabled lock touches no file');
  lock.release();
});

test('the lock file is created before the helper waits on it', async () => {
  const host = fakeHost();
  const first = await take(host);
  assert.deepEqual(host.ensured, [FILE]);
  first.release();
});

test('the second taker waits until the first releases, and release is safe to call twice', async () => {
  const host = fakeHost();
  const first = await take(host);
  assert.equal(first.held, true);
  let second = null;
  const waiting = take(host, { waitMs: 15000 }).then((lock) => { second = lock; });
  host.advance(300);
  await flush();
  assert.equal(second, null, 'the second taker is still waiting');
  first.release();
  first.release();
  await waiting;
  assert.equal(second.held, true);
  assert.equal(second.waitedMs, 300, 'waitedMs counts the wait on the clock');
  second.release();
});

test('a wait past its bound fails open: the taker runs without the lock and says so', async () => {
  const host = fakeHost();
  const first = await take(host);
  const pending = take(host, { waitMs: 300 });
  host.advance(300);
  const second = await pending;
  assert.equal(second.held, false);
  assert.equal(second.waitedMs, 300);
  assert.equal(host.queued(FILE), 0, 'the timed-out helper is gone from the lock queue');
  second.release();
  first.release();
  const third = await take(host, { waitMs: 15000 });
  assert.equal(third.held, true, 'the timed-out taker left nothing queued on the lock');
  third.release();
});

test('an aborted wait rejects and never takes the lock later', async () => {
  const host = fakeHost();
  const first = await take(host);
  const controller = new AbortController();
  const waiting = take(host, { waitMs: 15000, signal: controller.signal });
  host.advance(300);
  controller.abort();
  await assert.rejects(waiting, /abort/i);
  assert.equal(host.queued(FILE), 0, 'the aborted helper left the queue');
  first.release();
  await flush();
  const next = await take(host, { waitMs: 15000 });
  assert.equal(next.held, true);
  next.release();
  await assert.rejects(take(host, { signal: AbortSignal.abort() }), /abort/i);
});

test('a helper that exits before it holds the lock fails open', async () => {
  const host = fakeHost();
  const pending = take(host);
  host.heldBy(FILE).emit('exit', 1);
  const lock = await pending;
  assert.equal(lock.held, false);
});
