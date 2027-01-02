'use strict';

/**
 * Card task-20261222092724-642: a card's next start saves what an earlier holder left uncommitted (a park commit on
 * the holder's own branch) and never touches a worktree a turn or a Unity run is using. One test per design row; the
 * test names are the design table's. The rest of the table is in pool-start-keeps-holder-files.test.cjs.
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  git, read, put, OLD, MID, NEW, commitFile, headName, touch, floor, dirty, assertUntouched, assertParked, assertNotParked, assertWaitsCleared, isCardBlocked, assignedRefusal, priorAssigneeLine, isParkCommitSubject, HiveManager
} = require('../test-support/pool-start-floor.cjs');

test('a clean holder is released with no park commit', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  const tip = f.sha(f.branch);
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(f.sha(f.branch), tip);
});

test("the new worker starts with an idle holder's tracked edits", async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  put(wt, 'README.md', 'edited\n');
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(read(ctx.cwd, 'README.md'), 'edited\n');
  assert.ok(isParkCommitSubject(f.subject(f.branch)));
  assert.equal(git(ctx.cwd, 'status', '--porcelain'), '');
  assert.equal(f.bossMail(), 0);
});

test("an idle holder's untracked files are parked without mount links", async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  const pack = path.join(f.repo, 'pack');
  fs.mkdirSync(pack);
  fs.symlinkSync(pack, path.join(wt, 'Pack'));
  const ctx = await f.start();
  assertParked(f);
  assert.equal(read(ctx.cwd, 'new-x.txt'), 'untracked x\n');
  assert.equal(git(f.repo, 'ls-tree', '--name-only', f.branch, 'Pack'), '', 'the mount link is not committed');
});

test("a dead holder's files are parked and no keep or discard is asked", async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  await f.start();
  assertParked(f);
  assert.equal(f.card().dirtyWorktreeWait, undefined);
  assert.equal(f.bossMail(), 0);
});

test('the card note and start line name the parked branch and commit', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  const ctx = await f.start();
  const sha7 = f.sha(f.branch).slice(0, 7);
  assertParked(f);
  for (const [where, text] of [['card note', f.notes()], ['start line', priorAssigneeLine(ctx.prior)]]) {
    assert.ok(text.includes(f.branch) && text.includes(sha7), `the ${where} names ${f.branch} and ${sha7}: ${text}`);
  }
});

test('two dirty holders are both committed and both named on the card', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  const two = await f.worktree(`${f.holder}b`, { date: MID });
  dirty(wt);
  dirty(two, 'y');
  await f.start();
  assertParked(f);
  assertParked(f, `${f.holder}b/${f.id}`, 'y');
  assert.ok(f.notes().includes(f.branch));
  assert.ok(f.notes().includes(`${f.holder}b/${f.id}`));
});

test('between two park-only branches the newer files win', async (t) => {
  for (const newer of [0, 1]) {
    const f = await floor(t, { committed: false });
    const names = [f.holder, `${f.holder}b`];
    const trees = [await f.worktree(names[0], { commit: false }), await f.worktree(names[1], { commit: false })];
    trees.forEach((wt, i) => {
      put(wt, `only-${i}.txt`, 'x\n');
      touch(path.join(wt, `only-${i}.txt`), i === newer ? NEW : OLD);
    });
    const ctx = await f.start();
    assert.equal(headName(ctx.cwd), `${names[newer]}/${f.id}`);
  }
});

test('real commits outrank a park-only branch from a newer base', async (t) => {
  const f = await floor(t);
  await f.worktree(f.holder, { date: OLD });
  commitFile(f.repo, 'moved.txt', 'base moved\n', MID);
  const park = await f.worktree(`${f.holder}b`, { commit: false });
  dirty(park);
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch);
  assertParked(f, `${f.holder}b/${f.id}`);
});

test('a park commit never outranks newer real commits', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder, { date: OLD });
  dirty(wt);
  const newer = f.branchOnly(`${f.holder}x`, { date: MID });
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), newer);
  assertParked(f);
});

test('a park commit on top of the chosen branch is chosen', async (t) => {
  const f = await floor(t, { committed: false });
  const under = f.branchOnly(`${f.holder}x`, { date: MID });
  const wt = await f.worktree(f.holder, { from: under, commit: false });
  dirty(wt);
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(read(ctx.cwd, `work-${f.holder}x.txt`), `${f.holder}x\n`);
  assert.equal(read(ctx.cwd, 'new-x.txt'), 'untracked x\n');
});

/** h/card (one commit, dirty) is strictly inside x/card, which is one commit further. */
async function superseded(t) {
  const f = await floor(t);
  const wt = await f.worktree(f.holder, { date: OLD });
  const further = f.branchOnly(`${f.holder}x`, { from: f.branch, date: MID });
  dirty(wt);
  return { f, wt, further };
}

test('a dirty holder on a superseded branch is saved and the start goes on', async (t) => {
  const { f, further } = await superseded(t);
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), further);
  assertParked(f);
  assert.ok(f.notes().includes(f.branch));
});

test('a busy superseded holder is noted and not waited for', async (t) => {
  for (const why of ['mid-turn', 'park fails']) {
    const { f, wt, further } = await superseded(t);
    if (why === 'mid-turn') { f.live.add(f.holder); f.turning.add(f.holder); } else f.rejectCommits();
    const ctx = await f.start();
    assert.equal(headName(ctx.cwd), further, why);
    assertUntouched(wt, f.branch);
    assert.ok(f.notes().includes(wt), `${why}: the card names ${wt}: ${f.notes()}`);
    assertWaitsCleared(f);
  }
});

test('a busy base-tip holder with uncommitted files is waited for', async (t) => {
  const f = await floor(t, { committed: false });
  const wt = await f.worktree(f.holder, { commit: false });
  dirty(wt);
  f.branchOnly(`${f.holder}x`);
  f.live.add(f.holder);
  f.turning.add(f.holder);
  await assert.rejects(f.start());
  assertUntouched(wt, f.branch);
  assert.ok(f.blocked());
});

test("a claimant with its own worktree starts while other holders' files are saved", async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder, { date: OLD });
  dirty(wt);
  const own = await f.ownWorktree();
  const ctx = await f.start();
  assert.equal(ctx.cwd, own);
  assertParked(f);
});

test('a claimant with its own worktree does not wait for a busy holder', async (t) => {
  for (const why of ['mid-turn', 'park fails']) {
    const f = await floor(t);
    const wt = await f.worktree(f.holder, { date: OLD });
    dirty(wt);
    const own = await f.ownWorktree();
    if (why === 'mid-turn') { f.live.add(f.holder); f.turning.add(f.holder); } else f.rejectCommits();
    const ctx = await f.start();
    assert.equal(ctx.cwd, own, why);
    assertUntouched(wt, f.branch);
    assert.ok(f.notes().includes(wt), `${why}: the card names ${wt}: ${f.notes()}`);
  }
});

test("an assigned card with its own worktree starts despite another holder's dirty files", async (t) => {
  const f = await floor(t, { assigned: true });
  const wt = await f.worktree(f.holder, { date: OLD });
  dirty(wt);
  const own = await f.ownWorktree();
  const ctx = await f.start();
  assert.equal(ctx.cwd, own);
  assertUntouched(wt, f.branch);
  assertNotParked(f);
  assert.ok(f.notes().includes(wt), `the card names ${wt}: ${f.notes()}`);
});

test("an assigned card never parks a dead holder's files", async (t) => {
  const { f, wt } = await assignedRefusal(t);
  assertUntouched(wt, f.branch);
  assertNotParked(f);
});

test('a holder mid-turn keeps its files and the card waits', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  f.live.add(f.holder);
  f.turning.add(f.holder);
  await assert.rejects(f.start());
  assertUntouched(wt, f.branch);
  const held = f.card().branchHeldWait;
  assert.deepEqual([held?.holder, held?.path, held?.branch], [f.holder, wt, f.branch]);
});

/** h/card (commitless or older) holds dirty files; x/card is a diverged, newer branch the start picks. */
async function otherBranch(t, state) {
  const f = await floor(t);
  const wt = await f.worktree(f.holder, { date: OLD });
  dirty(wt);
  f.branchOnly(`${f.holder}x`, { date: MID });
  state(f, wt);
  await assert.rejects(f.start());
  assertUntouched(wt, f.branch);
  assert.equal(f.card().branchHeldWait?.path, wt, 'the wait names the busy holder, not the chosen branch');
  return { f, wt };
}

test('a busy holder on another branch of the card is waited for', async (t) => {
  await otherBranch(t, (f) => { f.live.add(f.holder); f.turning.add(f.holder); });
});

test("a Unity run on the holder's worktree makes the card wait", async (t) => {
  for (const running of [false, true]) {
    const f = await floor(t);
    const wt = await f.worktree(f.holder);
    dirty(wt);
    f.unity(f.holder, wt, { running });
    await assert.rejects(f.start());
    assertUntouched(wt, f.branch);
    assert.equal(f.card().branchHeldWait?.path, wt);
  }
});

test("the Unity wait lifts when the holder's run queue empties", async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  const done = f.unity(f.holder, wt);
  await assert.rejects(f.start());
  await f.sweep();
  assert.ok(f.card().branchHeldWait, 'still queued');
  done();
  await f.sweep();
  assert.equal(f.card().branchHeldWait, undefined);
  await f.start();
  assertParked(f);
});

test("a Unity wait on another branch's holder holds while queued and lifts after", async (t) => {
  let done;
  const { f } = await otherBranch(t, (g, wt) => { done = g.unity(g.holder, wt); });
  await f.sweep();
  assert.ok(f.card().branchHeldWait, 'still queued');
  done();
  await f.sweep();
  assert.equal(f.card().branchHeldWait, undefined);
  await f.start();
  assertParked(f);
});

test('the lifter holds every wait the gate would write again', async (t) => {
  const states = {
    'mid-turn': (f) => { f.live.add(f.holder); f.turning.add(f.holder); },
    'live on a card that holds the branch': (f) => {
      f.hive.writeTasks([...f.hive.tasks().tasks, { id: `${f.id}-other`, title: 'O', status: 'doing', project: 'TestProj', assignee: f.holder, dependsOn: [], testsReady: { branch: f.branch } }]);
      f.live.add(f.holder);
    },
    'queued Unity run': (f, wt) => { f.unity(f.holder, wt); }
  };
  for (const [name, state] of Object.entries(states)) {
    const f = await floor(t);
    const wt = await f.worktree(f.holder);
    dirty(wt);
    state(f, wt);
    await assert.rejects(f.start(), undefined, name);
    await f.sweep();
    assert.ok(f.card().branchHeldWait, `${name}: the wait stands`);
    assertUntouched(wt, f.branch);
  }
});

test("a busy detached holder's wait holds until its turn ends", async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder, { commit: false });
  git(wt, 'checkout', '-q', '--detach');
  commitFile(wt, 'work.txt', 'work\n', OLD, `work for ${f.id}`);
  dirty(wt);
  f.live.add(f.holder);
  f.turning.add(f.holder);
  await assert.rejects(f.start());
  await f.sweep();
  assert.ok(f.card().branchHeldWait, 'still mid-turn');
  assert.equal(read(wt, 'README.md'), 'edited x\n');
  f.turning.delete(f.holder);
  await f.sweep();
  assert.equal(f.card().branchHeldWait, undefined);
  await f.start();
});

test("requeuing a card leaves a busy holder's worktree untouched", async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  f.live.add(f.holder);
  f.turning.add(f.holder);
  f.set({ assignee: f.holder, status: 'todo' });
  f.hive.setPoolWorkerUnavailableSource((id) => id === f.holder);
  f.hive.startOrRequeueTodoCard(f.id, f.holder);
  assert.ok(!f.card().assignee, 're-queued to the pool');
  assertUntouched(wt, f.branch);
  assertNotParked(f);
});

/** An idle holder's worktree, detached on a commit that names the card, with uncommitted files. */
async function detached(t) {
  const f = await floor(t);
  const wt = await f.worktree(f.holder, { commit: false });
  git(wt, 'checkout', '-q', '--detach');
  commitFile(wt, 'work.txt', 'work\n', OLD, `work for ${f.id}`);
  dirty(wt);
  return { f, wt };
}
const rescueBranches = (f) => git(f.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue').split('\n').filter(Boolean);

test("a detached holder's files are committed on a rescue branch", async (t) => {
  const { f, wt } = await detached(t);
  const ctx = await f.start();
  const [rescue, ...more] = rescueBranches(f);
  assert.equal(more.length, 0);
  assertParked(f, rescue);
  assert.equal(fs.existsSync(wt), false, 'the gone holder leaves no folder behind: it moved to the start');
  assert.equal(git(ctx.cwd, 'status', '--porcelain'), '');
  assert.equal(read(ctx.cwd, 'new-x.txt'), 'untracked x\n');
});

test('a restart after the pin parks the detached holder on the next start', async (t) => {
  const { f, wt } = await detached(t);
  const rescue = `rescue/${f.id}/${f.holder}-${git(wt, 'rev-parse', 'HEAD').slice(0, 7)}`;
  git(wt, 'checkout', '-q', '-b', rescue);
  await f.start(new HiveManager(() => f.home));
  assertParked(f, rescue);
});

test('a restart before the park commit parks on the next start', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  await f.start(new HiveManager(() => f.home));
  assertParked(f);
});

test('a restart after the park commit makes no second commit and keeps the pick', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  await f.start();
  assertParked(f);
  const tip = f.sha(f.branch);
  await f.hive.flushWrites();
  const next = new HiveManager(() => f.home);
  const ctx = await f.start(next);
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(f.sha(f.branch), tip);
});

test('a holder stopped mid-merge is not committed', async (t) => {
  for (const op of ['merge', 'cherry-pick']) {
    const f = await floor(t);
    const wt = await f.worktree(f.holder);
    const side = f.branchOnly(`${f.holder}s`, { date: OLD });
    git(wt, op === 'merge' ? 'merge' : 'cherry-pick', ...(op === 'merge' ? ['--no-commit', '--no-ff'] : ['--no-commit']), side);
    if (op === 'cherry-pick') fs.writeFileSync(path.join(f.repo, '.git', 'worktrees', path.basename(git(wt, 'rev-parse', '--git-dir')), 'CHERRY_PICK_HEAD'), `${f.sha(side)}\n`);
    const tip = f.sha(f.branch);
    await assert.rejects(f.start(), undefined, op);
    assert.equal(f.sha(f.branch), tip, op);
    assert.ok(git(wt, 'status', '--porcelain'), `${op}: the files are still uncommitted`);
    assert.ok(f.blocked(), op);
  }
});

test('a holder on any branch the start can pick is parked, whatever the branch is called', async (t) => {
  const shapes = [
    ['testsReady names a later round', (f) => `${f.holder}/${f.id}-c2`, (branch) => ({ testsReady: { branch } })],
    ['testsReady names a branch without the card id', (f) => `${f.holder}/tests-work`, (branch) => ({ testsReady: { branch } })],
    ['the card text names a later round', (f) => `${f.worker}/${f.id}-c2`, (branch) => ({ brief: `Work is on ${branch}.` })]
  ];
  for (const [label, nameOf, patch] of shapes) {
    const f = await floor(t);
    const wt = await f.worktree(f.holder);
    const branch = nameOf(f);
    git(wt, 'branch', '-m', branch);
    f.hive.patchTask(f.id, patch(branch));
    dirty(wt);
    const ctx = await f.start();
    assertParked(f, branch);
    assert.equal(headName(ctx.cwd), branch, label);
    assert.equal(f.card().dirtyWorktreeWait, undefined, label);
  }
});

test('a restarted Camp keeps the Unity wait while the run is queued and lifts it once the run is dropped', async (t) => {
  const f = await floor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  const drop = f.unity(f.holder, wt);
  await assert.rejects(f.start());
  await f.hive.flushWrites();
  const hive = new HiveManager(() => f.home);
  const blocked = () => isCardBlocked(f.card(hive), hive.tasks().tasks);

  await hive.liftBranchHeldWaits();
  assert.equal(blocked(), true, 'still queued: the pool skips the card');
  drop();
  await hive.liftBranchHeldWaits();
  assert.equal(blocked(), false);
});

test("the worker's own card folder on another branch with a queued Unity run waits until the run is gone, also after a restart", async (t) => {
  const f = await floor(t);
  const wt = await f.ownWorktree();
  git(wt, 'checkout', '-q', '-b', 'other');
  const drop = f.unity(f.worker, wt);
  await assert.rejects(f.start(), /Unity runs queued or running there/);
  await f.hive.flushWrites();
  const hive = new HiveManager(() => f.home);
  const blocked = () => isCardBlocked(f.card(hive), hive.tasks().tasks);
  assert.equal(blocked(), true, 'the pool skips the card');

  await hive.liftBranchHeldWaits();
  assert.equal(blocked(), true, 'still queued');
  drop();
  await hive.liftBranchHeldWaits();
  assert.equal(blocked(), false);
});
