'use strict';

/**
 * Card camp-free-branch-of-finished-step: a card's next worker takes its branch while the last one is mid-turn on a
 * different card, and only then. One test per design row; the names are the design table's. Log rows behind it:
 * starts refused 2027-01-01 18:13, 18:23 and 18:32 CST although the holder's session was on another card.
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  git, read, put, headName, dirty, assertUntouched, assertParked, assertNotParked, isCardBlocked,
  busyFloor, processIn, assertRefused, assertFreed, heldOnlyBy
} = require('../test-support/busy-holder-floor.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { dormantWakeReason } = loadTs('src/shared/dormantWake.ts');

test('a holder mid-turn on another card with no open ledger card gives up a clean branch', async (t) => {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  f.busy();
  assert.equal(f.hive.liveHolder(f.holder).card, null, 'the ledger names no card for the holder');
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(headName(wt), 'HEAD');
  assert.ok(fs.existsSync(path.join(wt, 'README.md')), 'the folder stays');
});

test('a holder mid-turn on another card has its uncommitted files parked and the branch freed', async (t) => {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  dirty(wt);
  f.busy();
  const ctx = await f.start();
  assertParked(f);
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(read(ctx.cwd, 'new-x.txt'), 'untracked x\n');
  assert.equal(headName(wt), 'HEAD');
  assert.equal(read(wt, 'README.md'), 'edited x\n', 'the files stay in the old folder too');
  assert.equal(read(wt, 'new-x.txt'), 'untracked x\n');
});

test("a card outside the pool still asks about a busy holder's uncommitted files", async (t) => {
  const f = await busyFloor(t, { assigned: true });
  const wt = await f.worktree(f.holder);
  dirty(wt);
  f.busy();
  await assert.rejects(f.start());
  assertUntouched(wt, f.branch);
  assertNotParked(f);
  assert.equal(f.card().dirtyWorktreeWait?.path, wt, 'the keep or discard question is on the card');
});

test('a holder mid-turn in the wanted folder keeps it and the card records one wait', async (t) => {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  const link = path.join(f.home, 'link');
  fs.symlinkSync(wt, link);
  f.busy({ cwd: path.join(link, 'src') });
  put(wt, 'src/.keep', '');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'src');
  await assertRefused(f, wt);
  const first = f.card().branchHeldWait;
  await f.pass();
  assert.deepEqual(f.card().branchHeldWait, first, 'the same wait stands');
  assert.ok(f.blocked(), 'nothing starts the card meanwhile');
  assert.equal(f.rows('card-clone-failed').length, 1);
  f.busy();
  await assertFreed(f, wt);
});

test('a holder whose session is on this card keeps the branch from another folder', async (t) => {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  f.busy({ card: f.id });
  await heldOnlyBy(f, wt, () => f.busy());
});

test('a holder whose ledger card is this card keeps the branch', async (t) => {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  f.busy();
  const real = f.hive.liveHolder.bind(f.hive);
  let card = f.id;
  f.hive.liveHolder = (id) => (id === f.holder ? { ...real(id), card } : real(id));
  await heldOnlyBy(f, wt, () => { card = null; });
});

test('a holder on another card that uses this branch keeps it', async (t) => {
  // done: only the session names the card. todo: the ledger does too.
  for (const status of ['done', 'todo']) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    const ready = (branch) => f.hive.patchTask(f.other, { status, testsReady: { branch, worktree: wt, head: f.sha(f.branch), then: 'implement', uncovered: [] } });
    ready(f.branch);
    f.busy();
    await heldOnlyBy(f, wt, () => ready('someone/else'), status);
  }
});

test('a job queued or running in the wanted folder keeps the branch', async (t) => {
  for (const running of [false, true]) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    f.busy();
    const end = f.job(f.holder, { cwd: path.join(wt, 'src'), ...(running ? { ranIn: path.join(wt, 'src') } : {}) }, { running });
    await heldOnlyBy(f, wt, end, running ? 'running' : 'queued');
  }
});

test("a stopped holder's queued or running job keeps the branch", async (t) => {
  const kinds = {
    'queued job': (f, wt) => f.job(f.holder, { cwd: wt }),
    'running job': (f, wt) => f.job(f.holder, { cwd: wt, ranIn: wt }, { running: true }),
    'Unity run': (f, wt) => f.unity(f.holder, wt)
  };
  for (const [why, add] of Object.entries(kinds)) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    await heldOnlyBy(f, wt, add(f, wt), why);
  }
});

test("a resting holder's job keeps the branch", async (t) => {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  f.busy();
  f.rest();
  await heldOnlyBy(f, wt, f.job(f.holder, { cwd: wt }));
});

test("a job with no folder counts in its agent's working folder", async (t) => {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  await f.workspace(f.holder, wt);
  f.busy();
  f.job(f.holder, {});
  // The job stays queued: only where its agent works changes. Registering an agent forgets its session, so it is set again.
  await heldOnlyBy(f, wt, async () => { await f.workspace(f.holder, f.elsewhere); f.busy(); });
});

test('a job whose folder cannot be read keeps the branch', async (t) => {
  const files = {
    'not JSON': (f) => f.job(f.holder, '{"cwd":'),
    'running with no recorded folder': (f) => f.job(f.holder, { cwd: f.elsewhere }, { running: true })
  };
  for (const [why, add] of Object.entries(files)) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    f.busy();
    await heldOnlyBy(f, wt, add(f), why);
  }
});

test('a process with the wanted folder open keeps the branch', async (t) => {
  for (const why of ['cwd', 'open file']) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    f.busy();
    const end = why === 'cwd' ? await processIn(t, wt) : await processIn(t, f.elsewhere, path.join(wt, 'README.md'));
    await heldOnlyBy(f, wt, end, why);
  }
});

test('a holder whose use of the folder cannot be read keeps the branch', async (t) => {
  const unknown = {
    'no session card': (f) => { f.busy({ card: null }); return () => f.busy(); },
    'no session record': (f) => { f.noSession(); return () => f.busy(); },
    'no session folder': (f) => { f.busy({ cwd: null }); return () => f.busy(); },
    'still starting': (f) => { f.starting(f.holder, true); return () => f.starting(f.holder, false); },
    'no at-rest source': (f) => { const was = f.hive.agentAtRestSource; f.hive.agentAtRestSource = null; return () => { f.hive.agentAtRestSource = was; }; },
    '/proc cannot be read': (f) => { const was = f.hive.readProcs; f.hive.readProcs = () => []; return () => { f.hive.readProcs = was; }; }
  };
  for (const [why, hide] of Object.entries(unknown)) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    f.busy();
    await heldOnlyBy(f, wt, hide(f), why);
  }
});

test('a start checks the folder again right before it detaches', async (t) => {
  for (const why of ['the turn enters the folder', 'a job is queued there']) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    dirty(wt);
    const undo = f.duringPark(why, wt);
    await assertRefused(f, wt, why);
    assertParked(f);
    assert.equal(read(wt, 'new-x.txt'), 'untracked x\n', why + ': the files stay');
    undo();
    await assertFreed(f, wt, why);
  }
});

test('an assigned card waits for a busy holder instead of starting again', async (t) => {
  const f = await busyFloor(t, { assigned: true });
  const wt = await f.worktree(f.holder);
  f.busy({ cwd: wt });
  await assertRefused(f, wt);
  const started = [];
  f.hive.setFreshStartHook((who, card) => started.push([who, card]));
  f.live.add(f.worker);
  await f.pass();
  await f.pass();
  assert.ok(isCardBlocked(f.card(), [f.card()]), 'the card waits');
  assert.deepEqual(started, [], 'nothing starts it while the wait stands');
});

/** An assigned card refused in status, its worker then live and idle; starts lists the fresh starts. */
async function assignedWait(t, status) {
  const f = await busyFloor(t, { assigned: true });
  const wt = await f.worktree(f.holder);
  f.set({ status });
  f.busy({ cwd: wt });
  await assertRefused(f, wt, status);
  const starts = [];
  f.hive.setFreshStartHook((who, card) => starts.push([who, card]));
  return { f, starts };
}

async function startsOnce(t, status) {
  const { f, starts } = await assignedWait(t, status);
  f.live.add(f.worker);
  f.hive.setAgentIdleSource(() => true);
  assert.equal(f.plan(), null, 'the pool has nothing to claim');
  f.rest();
  await f.pass();
  assert.equal(f.card().branchHeldWait, undefined);
  assert.deepEqual(starts, [[f.worker, f.id]]);
  await f.pass();
  assert.equal(starts.length, 1, 'a second pass starts nothing');
}

test("an assigned card's wait ends with the holder's turn and its worker starts once", (t) => startsOnce(t, 'todo'));

test('an assigned doing card starts again when its wait ends', (t) => startsOnce(t, 'doing'));

test("a wait on the worker's own folder ends with the job there, whatever its own session does", async (t) => {
  for (const turning of [false, true]) {
    const f = await busyFloor(t, { assigned: true });
    const wt = await f.worktree(f.worker);
    dirty(wt);
    const files = { holder: f.worker, path: wt, branch: headName(wt), head: git(wt, 'rev-parse', 'HEAD'), hash: await f.clone.dirtyHash(wt) };
    f.patch({ dirtyWorktreeWait: { ...files, count: 1, deadHolder: false, own: true, since: '2027-01-01T00:00:00Z' } });
    f.record('discard');
    const end = f.job(f.worker, { cwd: wt });
    await assert.rejects(f.start(), /discard was not applied/);
    assert.deepEqual([f.card().branchHeldWait?.holder, f.card().branchHeldWait?.path], [f.worker, wt]);
    const starts = [];
    f.hive.setFreshStartHook((who, card) => starts.push([who, card]));
    f.live.add(f.worker);
    if (turning) f.turning.add(f.worker);
    await f.pass();
    assert.ok(f.card().branchHeldWait, 'the job still holds it');
    end();
    await f.pass();
    assert.equal(f.card().branchHeldWait, undefined, `its own session does not hold it (mid-turn: ${turning})`);
    assert.deepEqual(starts, [[f.worker, f.id]]);
    await f.start();
    assert.ok(!fs.existsSync(path.join(wt, 'new-x.txt')), 'the discard is applied');
  }
});

test('a dormant worker is woken for its card only after the wait ends', async (t) => {
  const { f, starts } = await assignedWait(t, 'todo');
  const why = () => dormantWakeReason(f.worker, f.hive.tasks().tasks, []);
  await f.pass();
  assert.equal(why(), null, 'no wake while the wait stands');
  f.rest();
  await f.pass();
  assert.deepEqual(why()?.taskIds, [f.id]);
  assert.deepEqual(starts, [], 'the dormant wake starts it, not the lift');
});

/** A pool card refused once and given back to the pool. */
async function poolWait(t) {
  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  f.busy({ cwd: wt });
  await assertRefused(f, wt);
  f.giveBack();
  return { f, wt };
}

test('passes during a held wait make no claim and no new refusal', async (t) => {
  const { f, wt } = await poolWait(t);
  for (let i = 0; i < 3; i++) {
    await f.pass();
    assert.ok(f.card().branchHeldWait, 'the wait stands');
    assert.equal(f.plan(), null, 'no claim is planned');
  }
  assert.equal(f.rows('card-clone-failed').length, 1, 'one refusal row');
  assert.equal(headName(wt), f.branch);
  f.busy();
  await f.pass();
  assert.equal(f.plan()?.cardId, f.id, 'the pool may claim it once the turn is elsewhere');
});

test("the wait ends with the holder's turn and the card starts once", async (t) => {
  for (const [why, over] of [['turn ended', (f) => f.rest()], ['turn left the folder', (f) => f.busy()]]) {
    const { f, wt } = await poolWait(t);
    over(f);
    await f.pass();
    assert.equal(f.plan()?.cardId, f.id, why);
    f.set({ assignee: f.worker, status: 'doing' });
    await assertFreed(f, wt, why);
    assert.equal(f.rows('card-clone-failed').length, 1, why + ': refused once, started once');
  }
});

test('a started or closed card keeps no held wait or release record', async (t) => {
  const since = '2027-01-01T00:00:00.000Z';
  for (const how of ['started', 'closed']) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    f.busy();
    f.patch({ branchHeldWait: { holder: f.holder, path: wt, branch: f.branch, since }, branchRelease: [{ holder: f.holder, path: wt, since }] });
    assert.ok(f.card().branchHeldWait && f.card().branchRelease);
    // A waiting card is not offered, so this start is given it: one picked before the wait was written.
    if (how === 'started') await f.hive.workerContextFor(f.hive.registry().agents[f.worker], f.hiveRoot, false, f.card());
    else { f.set({ status: 'done' }); await f.pass(); }
    assert.equal(f.card().branchHeldWait, undefined, how);
    assert.equal(f.card().branchRelease, undefined, how);
  }
});
