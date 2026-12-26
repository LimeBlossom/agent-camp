'use strict';

// Card 734: a merge declined only because the main tree has uncommitted edits kept nothing: the accepted done was
// dropped and a worker was started to send it again (32 declines in the log). Camp keeps the accept as card.mergeWait
// and merges it itself once those files are clean. This file: when the wait is set, read and retried.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { ID, A, CLEAN, FILE, EDIT, git, commit, floor, pooled, orphan, heldByW1, mailText, quiet, put, dirty, clean, edited, rows, replays, declines, set, restart, beat, landed, waiting, waits, ended } = require('../test-support/merge-wait-floor.cjs');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');

test('a dirty main tree keeps the accepted done and moves no card', async (t) => {
  const f = await waiting(t);
  const c = f.card();
  assert.equal(c.reviewPassed?.head, f.head0, 'the accept is kept');
  assert.match(String(c.review?.done?.body), /Branch: w1\/task-a/, 'the accepted done is kept');
  const { cause, branch, target, files } = c.mergeWait;
  assert.deepEqual({ cause, branch, target, files }, { cause: 'dirty', branch: A, target: 'main', files: [FILE] });
  assert.equal(fs.realpathSync(c.mergeWait.repo), fs.realpathSync(f.repo));
  assert.ok(Date.parse(c.mergeWait.since) > 0);
  assert.equal((await rows(f, 'card-move')).length + (await rows(f, 'fresh-done-asked')).length, 0, 'the card did not move');
  assert.equal(f.inbox('w1').length, f.workerMail0, 'the worker was not mailed');
  assert.equal(f.bossMails().length, f.bossMail0, 'the Boss was not mailed');
  assert.equal(edited(f), EDIT);
  assert.equal(f.tip(), f.base0);
});

test('a waiting merge shows the files it waits on', async (t) => {
  const f = await waiting(t);
  const wait = computeWaitingOn(f.card(), f.ledger()).find((w) => w.kind === 'merge');
  assert.deepEqual(wait?.files, [FILE]);
});

// The merge review ends in a dry run and then the merge itself; the edit lands before one or the other.
for (const [site, arm] of [
  ['before the dry run', (f, once) => f.hive.setMergeReviewer({ reviewBranch: async () => CLEAN, writingCheck: () => { once(); return CLEAN; } })],
  ['before the merge itself', (f, once) => {
    const real = f.hive.cancelMergeForSendBack;
    let calls = 0;
    f.hive.cancelMergeForSendBack = function (...a) { if (++calls === 2) once(); return real.apply(this, a); };
  }]
]) {
  test(`a main tree that turns dirty during the merge review waits instead of holding for the Boss (${site})`, async (t) => {
    const f = await pooled(t);
    f.head0 = f.head();
    let edits = 0;
    arm(f, () => { if (edits++ === 0) dirty(f); });
    const mails = f.bossMails().length;
    f.report(f.accept());
    await f.until(async () => edits > 0 && (!!f.card().mergeWait || (await rows(f, 'auto-merge-held')).length > 0), 'the merge review to end');
    await quiet(f);
    waits(f);
    assert.equal((await rows(f, 'auto-merge-held')).length, 0, 'not held');
    assert.equal(f.bossMails().length, mails, 'the Boss was not mailed');
    clean(f);
    await beat(f);
    await landed(f, f.head0);
  });
}

test('a main tree dirty during the merge review of an unaccepted head still holds for the Boss', async (t) => {
  const f = await floor(t, { typed: true });
  f.hive.setMergeReviewer({ reviewBranch: async () => { dirty(f); return CLEAN; } });
  f.done();
  await f.until(async () => (await rows(f, 'auto-merge-held')).length > 0, 'the hold');
  await quiet(f);
  ended(f, 'no accept, no wait');
  assert.match(f.bossText(), /not merged after review/);
  assert.ok(f.card().review?.by, 'a reviewer is the next actor');
});

for (const [name, passed] of [['no accept', undefined], ['an accept of another head', 'base']]) {
  test(`a dirty decline at a head the accept does not cover asks for a fresh done (${name})`, async (t) => {
    const f = await pooled(t);
    dirty(f);
    if (passed) set(f, { reviewPassed: { repo: f.repo, branch: A, target: 'main', head: f.tip(), by: 'sprig', at: new Date().toISOString() } });
    f.hive.autoFfMergeOnDone('w1', { to: 'boss', act: 'done', cardId: ID, subject: ID + ' done', body: f.doneBody() });
    await f.until(async () => (await declines(f)) > 0, 'the dirty decline');
    await quiet(f);
    ended(f, 'nothing accepted to keep');
    heldByW1(f);
    assert.match(mailText(f, 'w1') + f.card().notes, /fresh done/);
  });
}

test('a clean main tree lands the waiting merge with no done from the worker', async (t) => {
  const f = await waiting(t);
  clean(f);
  await beat(f);
  await landed(f, f.head0);
  assert.equal(f.inbox('w1').filter((m) => /fresh done/.test(m.body)).length, 0, 'no worker turn was asked for');
});

test('a main tree that stays dirty is never merged over', async (t) => {
  const f = await waiting(t);
  const before = { wait: f.card().mergeWait, at: f.card().updatedAt, replays: await replays(f) };
  for (let i = 0; i < 3; i++) await beat(f);
  assert.deepEqual({ wait: f.card().mergeWait, at: f.card().updatedAt, replays: await replays(f) }, before, 'no write and no replay');
  assert.equal(f.tip(), f.base0);
  assert.equal(edited(f), EDIT, 'the uncommitted edit is untouched');
});

test('unrelated dirty files do not hold a waiting merge', async (t) => {
  const f = await waiting(t);
  clean(f);
  put(f, 'base.txt', EDIT);
  put(f, 'notes/new.txt', EDIT);
  await beat(f);
  await landed(f, f.head0);
  assert.deepEqual(['base.txt', 'notes/new.txt'].map((p) => fs.readFileSync(path.join(f.repo, p), 'utf8')), [EDIT, EDIT]);
});

for (const [name, breakIt] of [
  ['branch gone', (f) => { git('-C', f.repo, 'worktree', 'remove', '--force', f.wts[A]); git('-C', f.repo, 'branch', '-D', A); }],
  ['git status fails', (f) => fs.writeFileSync(path.join(f.repo, '.git', 'index'), 'not an index')]
]) {
  test(`a waiting merge whose repo or branch cannot be read goes back to the gate once (${name})`, async (t) => {
    const f = await waiting(t);
    const before = await replays(f);
    breakIt(f);
    await beat(f);
    await f.until(async () => (await replays(f)) > before, 'the replay');
    await quiet(f);
    ended(f);
    await beat(f);
    await beat(f);
    assert.equal(await replays(f), before + 1, 'one replay, no loop');
    assert.equal(f.tip(), f.base0, 'nothing merged');
    assert.equal(edited(f), EDIT);
  });
}

test('a second dirty decline waits again and lands once clean', async (t) => {
  const f = await waiting(t);
  clean(f);
  f.holdReplay();
  await beat(f);
  ended(f, 'the beat clears the wait before it replays');
  dirty(f);
  f.release();
  await f.until(async () => (await declines(f)) > 1, 'the second dirty decline');
  await quiet(f);
  waits(f);
  assert.equal(f.tip(), f.base0);
  clean(f);
  await beat(f);
  await landed(f, f.head0);
});

test('a waiting merge survives a Camp restart and lands once clean', async (t) => {
  const f = await waiting(t);
  const before = await replays(f);
  await restart(f);
  waits(f);
  assert.equal(await replays(f), before, 'the restart replays nothing onto a dirty tree');
  assert.equal(edited(f), EDIT);
  clean(f);
  await beat(f);
  await landed(f, f.head0);
});

test('a restart between the retry and its merge replays the accepted done', async (t) => {
  const f = await waiting(t);
  clean(f);
  f.holdReplay();
  await beat(f);
  ended(f);
  assert.equal(f.isDone(), false);
  await restart(f);
  await landed(f, f.head0);
});

test('a retry that cannot send its replay tells the Boss once (no worker)', async (t) => {
  const f = await waiting(t);
  const reg = f.hive.registry(); reg.agents.w1.archived = true; fs.writeFileSync(path.join(f.hive.root(), 'registry.json'), JSON.stringify(reg));
  orphan(f, (c) => ({ review: { ...c.review, done: { ...c.review.done, from: undefined } } }));
  waits(f);
  clean(f);
  await beat(f);
  await beat(f);
  ended(f);
  assert.equal((await rows(f, 'review-boss-exception')).length, 1);
  assert.match(f.bossText(), /no worker to replay/);
  assert.equal(f.tip(), f.base0);
});

test('a retry that cannot send its replay tells the Boss once (the write fails)', async (t) => {
  const f = await waiting(t);
  clean(f);
  const real = f.hive.store.writeText;
  f.hive.store.writeText = function (file, ...a) { if (/review-accepted-/.test(file)) throw new Error('disk full'); return real.call(this, file, ...a); };
  t.after(() => { f.hive.store.writeText = real; });
  await beat(f);
  await beat(f);
  ended(f);
  assert.equal((await rows(f, 'review-boss-exception')).length, 1);
  assert.match(f.bossText(), /disk full/);
});

test('a waiting merge whose target moved takes the rebase route', async (t) => {
  const f = await waiting(t);
  clean(f);
  commit(f.repo, 'other.txt', 'another card landed\n');
  await beat(f);
  await f.until(() => /Rebuild on top of main/.test(mailText(f, 'w1') + f.card().notes), 'the rebuild ask');
  await quiet(f);
  heldByW1(f);
  ended(f);
  assert.equal(f.onBase(f.head0), false);
});

test('a waiting merge whose branch head moved gets a new review and does not merge', async (t) => {
  const f = await waiting(t);
  commit(f.wts[A], 'late.txt', 'a commit after the review\n');
  clean(f);
  await beat(f);
  await f.until(() => !!f.openReview(), 'a review of the new head');
  await quiet(f);
  assert.equal(f.openReview().reviewOf.head, f.head());
  ended(f);
  assert.equal(f.tip(), f.base0, 'nothing merged');
});

test('the worker-wake beat runs the merge retry on every tick, and the app start does not', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-wait-734-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const load = Module._load;
  const noop = new Proxy(function () {}, { get: () => noop, apply: () => undefined });
  const electron = new Proxy({}, { get: (_t, k) => (k === 'app' ? { getPath: () => dir, isPackaged: false } : noop) });
  t.mock.method(Module, '_load', function (req, ...rest) { return req === 'electron' ? electron : load.call(this, req, ...rest); });
  loadTs('src/main/mainPool.ts');
  const boot = loadTs('src/main/mainBoot.ts');
  const { releaseWorkerWaits } = loadTs('src/main/mainServices.ts');
  const saved = boot.hive;
  t.after(() => { boot.hive = saved; });
  const ran = [];
  // A floor that is off: every other beat returns at once, so only the park release and the merge retry are seen.
  boot.hive = {
    enabled: () => false, root: () => dir, tasks: () => ({ tasks: [] }),
    releaseWorkerWaits: ({ appStart }) => { ran.push(appStart ? 'release at start' : 'release'); return []; },
    retryMergeWaits: () => { ran.push('retry'); },
  };
  releaseWorkerWaits(true);
  assert.deepEqual(ran.splice(0), ['release at start'], 'the app start leaves the waiting merges to the first beat');

  const ticks = new Map(); // the handle each armed interval got, and its callback
  t.mock.method(globalThis, 'setInterval', (fn) => { const handle = { unref() {} }; ticks.set(handle, fn); return handle; });
  t.mock.method(globalThis, 'setTimeout', () => ({ unref() {} }));
  boot.armAlwaysOnBeats();
  const tick = ticks.get(boot.workerWakeTimer);
  assert.equal(typeof tick, 'function', 'the worker-wake timer is armed');
  ran.length = 0;
  tick();
  tick();
  assert.deepEqual(ran, ['release', 'retry', 'release', 'retry']);
});
