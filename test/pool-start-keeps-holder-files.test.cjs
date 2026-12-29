'use strict';

/**
 * Card task-20261222092724-642, second half of the design table: a park that fails, the Boss's keep and discard
 * answers, the waits a start ends and the refusals that leave the card off the claim.
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  git, read, put, MID, NEW, commitFile, headName, EDITOR, floor, dirty, assertUntouched, assertParked, assertNotParked, assertWaitsCleared, failedPark, assignedRefusal, cloneFolder, isParkCommitSubject, scratchRoot, HiveManager
} = require('../test-support/pool-start-floor.cjs');


/** A discard leaves no uncommitted file, and a saved copy; the folder stays or moves to the claimant. */
const assertDiscarded = (f, wt) => {
  if (fs.existsSync(wt)) assert.equal(git(wt, 'status', '--porcelain'), '', 'the discarded files are gone');
  assert.ok(git(f.repo, 'for-each-ref', 'refs/camp-discard'), 'a copy is saved');
};

test('a rejected park leaves the files and asks the Boss', async (t) => {
  const { f, wt } = await failedPark(t);
  assertUntouched(wt, f.branch);
  assert.equal(f.card().dirtyWorktreeWait.parkFailed, true);
  assert.equal(f.bossMail(), 1);
});

test('a park that leaves the tree dirty is treated as failed', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  // The commit itself succeeds and the hook then writes a file, so only the check after the commit can see it.
  const hook = path.join(f.repo, '.git', 'hooks', 'post-commit');
  put(path.dirname(hook), 'post-commit', '#!/bin/sh\necho late > written-by-hook.txt\n');
  fs.chmodSync(hook, 0o755);
  await assert.rejects(f.start(), /still uncommitted after the commit/);
  assert.equal(f.card().dirtyWorktreeWait?.parkFailed, true);
});

test('editor-only changes do not block a start or get committed', async (t) => {
  for (const assigned of [false, true]) {
    const f = await floor(t, { assigned, unity: true });
    const wt = await f.worktree(f.holder);
    put(wt, EDITOR, 'recent: scene\n');
    const tip = f.sha(f.branch);
    await f.start();
    assert.equal(f.sha(f.branch), tip);
    assert.equal(f.card().dirtyWorktreeWait, undefined);
    assert.equal(f.bossMail(), 0);
  }
});

test('real files and a modified editor file are parked without the editor file', async (t) => {
  const f = await floor(t, { unity: true });
  const wt = await f.worktree(f.holder);
  dirty(wt);
  put(wt, EDITOR, 'recent: scene\n');
  const ctx = await f.start();
  assertParked(f);
  assert.equal(git(f.repo, 'show', `${f.branch}:${EDITOR}`), 'recent: none');
  assert.equal(headName(ctx.cwd), f.branch);
});

test('an edited editor file is restored before the own worktree switches branch', async (t) => {
  const f = await floor(t, { unity: true });
  await f.worktree(f.holder, { date: MID });
  const own = path.join(scratchRoot, f.worker, cloneFolder(f.repo, f.id));
  git(f.repo, 'worktree', 'add', '-q', '-b', `${f.worker}/elsewhere`, own, 'main');
  put(own, EDITOR, 'recent: scene\n');
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(read(ctx.cwd, EDITOR), 'recent: none\n');
  assert.ok(!isParkCommitSubject(f.subject(`${f.worker}/elsewhere`)));
});

/** Keep recorded for a holder whose park failed, then the hook is gone and the card starts. */
async function kept(t, opts) {
  const { f, wt, allow } = await failedPark(t, opts);
  allow();
  f.record('keep');
  await f.start();
  return { f, wt };
}
/** The next claim of the same card. */
const restartCard = (f) => f.set({ assignee: f.worker, status: 'doing' });

test('a recorded keep stops the park and is remembered', async (t) => {
  for (const assigned of [false, true]) {
    let f;
    let wt;
    if (assigned) {
      ({ f, wt } = await assignedRefusal(t));
      f.record('keep');
      await f.start();
    } else ({ f, wt } = await kept(t));
    assertNotParked(f);
    assert.equal(read(wt, 'new-x.txt'), 'untracked x\n');
    assert.equal(read(wt, 'README.md'), 'edited x\n');
    assertWaitsCleared(f);
    assert.deepEqual(f.card().dirtyWorktreeKept?.map((k) => k.path), [wt]);
  }
});

test("an assigned card's keep is remembered for the next start", async (t) => {
  const { f, wt } = await assignedRefusal(t, { committed: false });
  f.record('keep');
  await f.start();
  restartCard(f);
  await f.start();
  assert.equal(f.card().dirtyWorktreeWait, undefined, 'no new question');
  assert.equal(read(wt, 'new-x.txt'), 'untracked x\n');
});

test('a kept holder is neither parked nor refused on the next start', async (t) => {
  // A commitless holder (Boss, 12-24 18:32 CST): no branch release hides a forgotten keep.
  const { f, wt } = await kept(t, { committed: false });
  restartCard(f);
  await f.start();
  assertNotParked(f);
  assert.equal(read(wt, 'new-x.txt'), 'untracked x\n');
  assertWaitsCleared(f);
});

test('a busy kept holder on the chosen branch is waited for before it is detached', async (t) => {
  const { f, wt, allow } = await failedPark(t);
  allow();
  f.record('keep');
  f.unity(f.holder, wt);
  await assert.rejects(f.start());
  assert.equal(headName(wt), f.branch, 'not detached while a run uses it');
  assert.equal(f.card().branchHeldWait?.path, wt);
  assert.ok(f.blocked());
});

test('an edit to a kept dirty file ends the keep', async (t) => {
  for (const assigned of [false, true]) {
    let f;
    let wt;
    if (assigned) {
      ({ f, wt } = await assignedRefusal(t, { committed: false }));
      f.record('keep');
      await f.start();
    } else {
      f = await floor(t, { committed: false });
      wt = await f.worktree(f.holder, { commit: false });
      dirty(wt);
      const allow = f.rejectCommits();
      await assert.rejects(f.start());
      allow();
      f.record('keep');
      await f.start();
    }
    put(wt, 'README.md', 'edited again\n');
    restartCard(f);
    if (assigned) await assert.rejects(f.start(), /uncommitted files/);
    else {
      await f.start();
      assert.ok(isParkCommitSubject(f.subject(f.branch)));
      assert.equal(git(f.repo, 'show', `${f.branch}:README.md`), 'edited again');
    }
  }
});

test('a new commit or file in a kept worktree ends the keep', async (t) => {
  for (const change of ['file', 'commit']) {
    const { f, wt } = await assignedRefusal(t, { committed: false });
    f.record('keep');
    await f.start();
    if (change === 'file') put(wt, 'later.txt', 'later\n');
    else commitFile(wt, 'later.txt', 'later\n', NEW);
    restartCard(f);
    await assert.rejects(f.start(), /uncommitted files/, change);
  }
});

test('a recorded discard drops only the worktree it was asked about', async (t) => {
  const f = await floor(t);
  const trees = [await f.worktree(f.holder), await f.worktree(`${f.holder}b`, { date: MID })];
  trees.forEach((wt) => dirty(wt));
  const allow = f.rejectCommits();
  await assert.rejects(f.start());
  const asked = f.card().dirtyWorktreeWait?.path;
  assert.ok(trees.includes(asked));
  allow();
  f.record('discard');
  await f.start();
  assertDiscarded(f, asked);
  const kept = asked === trees[0] ? `${f.holder}b/${f.id}` : f.branch;
  assert.ok(isParkCommitSubject(f.subject(kept)), "the other holder's files are parked");
});

test("an assigned card's discard removes the worktree it was asked about", async (t) => {
  const { f, wt } = await assignedRefusal(t);
  f.record('discard');
  await f.start();
  assert.ok(!fs.existsSync(wt));
  assertWaitsCleared(f);
});

/** A pool card whose discard is recorded and whose holder then queued a Unity run. */
async function busyDiscard(t) {
  const { f, wt, allow } = await failedPark(t);
  allow();
  f.record('discard');
  const done = f.unity(f.holder, wt);
  await assert.rejects(f.start());
  return { f, wt, done };
}
const assertAnswerHeld = (f, wt, answer) => {
  assert.equal(f.card().dirtyWorktreeWait?.path, wt, 'the dirty wait stays');
  assert.equal(f.card().dirtyWorktreeResolution, answer, 'the answer stays');
};

test('a discard refused for a busy holder keeps the pool off the card until the holder is free', async (t) => {
  const { f, wt } = await busyDiscard(t);
  assertUntouched(wt, f.branch);
  assertAnswerHeld(f, wt, 'discard');
  const held = f.card().branchHeldWait;
  assert.deepEqual([held?.holder, held?.path, held?.branch], [f.holder, wt, f.branch]);
  assert.ok(f.blocked());
});

test('a discard held for a busy holder is applied once the holder is free', async (t) => {
  const { f, wt, done } = await busyDiscard(t);
  await f.sweep();
  assertAnswerHeld(f, wt, 'discard');
  assert.ok(f.blocked(), 'the sweep leaves it off the claim while the run is queued');
  done();
  await f.sweep();
  assert.equal(f.card().branchHeldWait, undefined);
  assert.ok(!f.blocked());
  assertAnswerHeld(f, wt, 'discard');
  await f.start();
  assertDiscarded(f, wt);
  assertWaitsCleared(f);
});

test("an assigned card's discard held for a busy holder survives to a later start", async (t) => {
  for (const ownTree of [false, true]) {
    const { f, wt } = await assignedRefusal(t);
    f.record('discard');
    if (ownTree) await f.ownWorktree();
    const done = f.unity(f.holder, wt);
    await assert.rejects(f.start(), undefined, `own worktree: ${ownTree}`);
    await f.sweep();
    assertUntouched(wt, f.branch);
    assertAnswerHeld(f, wt, 'discard');
    done();
    await f.sweep();
    await f.start();
    assertDiscarded(f, wt);
    assertWaitsCleared(f);
  }
});

test('an answered keep or discard survives a sweep that runs while the holder is busy and is applied at the later start', async (t) => {
  for (const answer of ['keep', 'discard']) {
    for (const assigned of [false, true]) {
      let f;
      let wt;
      if (assigned) ({ f, wt } = await assignedRefusal(t));
      else {
        let allow;
        ({ f, wt, allow } = await failedPark(t));
        allow();
      }
      f.record(answer);
      const done = f.unity(f.holder, wt);
      await f.sweep();
      assertAnswerHeld(f, wt, answer);
      done();
      await f.start();
      if (answer === 'discard') assert.ok(!fs.existsSync(wt));
      else {
        assertNotParked(f);
        assert.equal(read(wt, 'new-x.txt'), 'untracked x\n');
      }
      assertWaitsCleared(f);
    }
  }
});

test('the sweep never lifts a wait with a recorded answer', async (t) => {
  const changes = {
    clean: (wt) => { git(wt, 'checkout', '-q', '--', 'README.md'); fs.unlinkSync(path.join(wt, 'new-x.txt')); },
    moved: (wt) => { commitFile(wt, 'moved.txt', 'moved\n', NEW); },
    removed: (wt) => { fs.rmSync(wt, { recursive: true, force: true }); }
  };
  for (const answer of ['keep', 'discard']) {
    for (const [name, change] of Object.entries(changes)) {
      const { f, wt } = await assignedRefusal(t);
      f.record(answer);
      change(wt);
      await f.sweep();
      assertAnswerHeld(f, wt, answer);
    }
  }
});

test('a discard never removes files newer than its question', async (t) => {
  const changes = {
    content: (f, wt) => put(wt, 'README.md', 'edited since\n'),
    head: (f, wt) => commitFile(wt, 'since.txt', 'since\n', NEW),
    'no hash': (f) => f.set({ dirtyWorktreeWait: { ...f.card().dirtyWorktreeWait, hash: undefined } })
  };
  for (const assigned of [false, true]) {
    for (const [name, change] of Object.entries(changes)) {
      let f;
      let wt;
      if (assigned) ({ f, wt } = await assignedRefusal(t));
      else {
        let allow;
        ({ f, wt, allow } = await failedPark(t));
        allow();
      }
      assert.ok(f.card().dirtyWorktreeWait.hash, 'the question records what it was asked about');
      f.record('discard');
      change(f, wt);
      await assert.rejects(f.start(), undefined, name);
      assert.ok(fs.existsSync(path.join(wt, 'new-x.txt')), name);
      assert.equal(f.card().dirtyWorktreeResolution, undefined, `${name}: asked again`);
      assert.equal(f.card().dirtyWorktreeWait?.head, git(wt, 'rev-parse', 'HEAD'), name);
      assert.ok(f.card().dirtyWorktreeWait?.hash, name);
      await f.sweep();
      assert.ok(f.card().dirtyWorktreeWait, `${name}: the sweep leaves the new question`);
      assert.ok(f.blocked(), name);
    }
  }
});

test('a discard that fails asks again instead of looping', async (t) => {
  for (const assigned of [false, true]) {
    let f;
    let wt;
    if (assigned) ({ f, wt } = await assignedRefusal(t));
    else {
      let allow;
      ({ f, wt, allow } = await failedPark(t));
      allow();
    }
    const mails = f.bossMail();
    f.record('discard');
    // A blocked index lock: no copy can be staged, so nothing may be cleared. A folder, since a dead git's lock file is.
    fs.mkdirSync(path.join(git(wt, 'rev-parse', '--absolute-git-dir'), 'index.lock'));
    await assert.rejects(f.start());
    assert.ok(fs.existsSync(wt));
    assert.equal(f.card().dirtyWorktreeResolution, undefined);
    assert.ok(f.bossMail() > mails, 'the Boss is told why');
    await f.sweep();
    assert.ok(f.card().dirtyWorktreeWait, 'the sweep leaves the new question');
    assert.ok(f.blocked());
  }
});

test('an answer whose worktree is gone is cleared without a new question', async (t) => {
  for (const answer of ['keep', 'discard']) {
    const { f, wt, allow } = await failedPark(t);
    allow();
    f.record(answer);
    const mails = f.bossMail();
    git(f.repo, 'worktree', 'remove', '--force', wt);
    await f.start(new HiveManager(() => f.home));
    assertWaitsCleared(f);
    assert.equal(f.bossMail(), mails);
  }
});

test('a second failed park asks its own question', async (t) => {
  const f = await floor(t);
  const trees = [await f.worktree(f.holder), await f.worktree(`${f.holder}b`, { date: MID })];
  trees.forEach((wt) => dirty(wt));
  f.rejectCommits();
  await assert.rejects(f.start());
  const first = f.card().dirtyWorktreeWait?.path;
  f.record('discard');
  await assert.rejects(f.start());
  assertDiscarded(f, first);
  assert.equal(f.card().dirtyWorktreeWait?.path, trees.find((w) => w !== first));
  assert.equal(f.card().dirtyWorktreeResolution, undefined);
});

test('an answer with no wait discards nothing', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  f.record('discard');
  const ctx = await f.start();
  // The parked, clean folder of a gone holder may move to the worker (as a clean one always has): the files survive.
  assert.equal(read(ctx.cwd, 'new-x.txt'), 'untracked x\n');
  assertParked(f);
  assertWaitsCleared(f);
});

test('a park-failed wait keeps the pool off the card', async (t) => {
  const { f } = await failedPark(t);
  assert.ok(f.blocked());
});

test('the pool claims a park-failed card once keep or discard is recorded', async (t) => {
  for (const answer of ['keep', 'discard']) {
    const { f } = await failedPark(t);
    f.record(answer);
    assert.ok(!f.blocked(), answer);
  }
});

test('a park-failed wait is lifted once the holder is clean, moved or removed', async (t) => {
  const changes = {
    clean: (f, wt) => { git(wt, 'checkout', '-q', '--', 'README.md'); fs.unlinkSync(path.join(wt, 'new-x.txt')); },
    moved: (f, wt) => commitFile(wt, 'moved.txt', 'moved\n', NEW),
    removed: (f, wt) => git(f.repo, 'worktree', 'remove', '--force', wt)
  };
  for (const [name, change] of Object.entries(changes)) {
    const { f, wt, allow } = await failedPark(t);
    allow();
    await f.sweep();
    assert.ok(f.card().dirtyWorktreeWait, `${name}: still dirty, the wait stands`);
    change(f, wt);
    await f.sweep();
    assert.equal(f.card().dirtyWorktreeWait, undefined, name);
    assert.equal(f.card().dirtyWorktreeResolution, undefined, name);
  }
});

test('an old pool wait is lifted', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  f.set({ dirtyWorktreeWait: { holder: f.holder, path: wt, branch: f.branch, head: git(wt, 'rev-parse', 'HEAD'), count: 2, deadHolder: true, since: '2026-12-22T08:01:00Z' } });
  await f.sweep();
  assert.equal(f.card().dirtyWorktreeWait, undefined);
  await f.start();
  assertParked(f);
});

test('a wait the start would no longer refuse is lifted', async (t) => {
  const cases = {
    'editor files only': async (f, wt) => {
      git(wt, 'checkout', '-q', '--', 'README.md');
      fs.unlinkSync(path.join(wt, 'new-x.txt'));
      put(wt, EDITOR, 'recent: scene\n');
    },
    'claimant has its own worktree': async (f) => { await f.ownWorktree(); },
    'superseded holder': async (f) => { f.branchOnly(`${f.holder}x`, { from: f.branch, date: NEW }); },
    'kept holder': async (f, wt) => {
      const wait = f.card().dirtyWorktreeWait;
      f.record('keep');
      await f.start();
      f.set({ assignee: f.worker, status: 'doing', dirtyWorktreeWait: wait });
    }
  };
  for (const [name, change] of Object.entries(cases)) {
    const { f, wt } = await assignedRefusal(t, { unity: true });
    await f.sweep();
    assert.ok(f.card().dirtyWorktreeWait, `${name}: the wait stands before the change`);
    await change(f, wt);
    await f.sweep();
    assert.equal(f.card().dirtyWorktreeWait, undefined, name);
  }
});

test('a successful start clears the recorded waits', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  const stale = { holder: f.holder, path: wt, since: '2026-12-22T08:01:00Z' };
  f.set({ branchHeldWait: { ...stale, branch: f.branch }, dirtyWorktreeWait: { ...stale, branch: f.branch, count: 1, deadHolder: false }, dirtyWorktreeResolution: 'keep' });
  // A blocked card is not offered, so the start is given the card itself.
  const ctx = await f.hive.workerContextFor(f.hive.registry().agents[f.worker], f.hiveRoot, false, f.card());
  assert.equal(headName(ctx.cwd), f.branch);
  assertWaitsCleared(f);
});

test('every refused pool start leaves the card off the claim', async (t) => {
  const refusals = {
    'mid-turn holder': (f) => { f.live.add(f.holder); f.turning.add(f.holder); },
    'queued Unity run': (f, wt) => { f.unity(f.holder, wt); },
    'rejected park': (f) => { f.rejectCommits(); }
  };
  for (const [name, refuse] of Object.entries(refusals)) {
    const f = await floor(t);
    const wt = await f.worktree(f.holder);
    dirty(wt);
    refuse(f, wt);
    await assert.rejects(f.start(), undefined, name);
    assert.ok(f.blocked(), name);
  }
});
