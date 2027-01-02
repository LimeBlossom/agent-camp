'use strict';

/**
 * Card camp-free-branch-of-finished-step: a worker that gives up a card leaves a record on it, and the pool pass frees
 * the branch once that worker's turn is off the folder. One test per design row; the names are the design table's.
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  git, read, put, headName, dirty, assertUntouched, assertParked, assertNotParked, busyFloor, assertRefused, assertFreed, HiveManager
} = require('../test-support/busy-holder-floor.cjs');
const F = require('../test-support/agent-rename-floor.cjs');

const MAIN_POOL = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainPool.ts'), 'utf8');

/** The holder works the card in wt, with its turn still in that folder; no record yet. */
async function working(t, opts) {
  const f = await busyFloor(t, opts);
  const wt = await f.worktree(f.holder);
  f.give(f.holder);
  f.busy({ cwd: wt, card: f.id });
  return { f, wt };
}

/** The card leaves its holder: a pool card goes back to the pool, an assigned one to the next worker. */
const letGo = (f) => {
  if (f.card().assignment === 'pool') assert.ok(f.hive.requeuePoolCard(f.id, 'back to the pool'));
  else f.set({ assignee: f.worker, status: 'todo' });
};
/** As working, after the card left and with the record on it. */
async function released(t, opts) {
  const { f, wt } = await working(t, opts);
  letGo(f);
  assert.deepEqual(f.releases(), [f.holder], 'the holder is recorded');
  return { f, wt };
}

test("a requeued card records its holder's branch for release", async (t) => {
  const { f } = await working(t);
  assert.ok(f.hive.requeuePoolCard(f.id, 'back to the pool'));
  assert.deepEqual(f.releases(), [f.holder]);
  assert.ok(Date.parse(f.card().branchRelease[0].since), 'since is a time');
});

test("a taken over card records the former holder's branch for release", async (t) => {
  for (const assigned of [false, true]) {
    const { f } = await working(t, { assigned });
    f.set({ assignee: f.worker });
    assert.deepEqual(f.releases(), [f.holder]);
  }
});

const STEPS = [{ title: 'build', kind: 'code' }, { title: 'wire', kind: 'code' }];
const ready = (f, wt) => ({ branch: f.branch, worktree: wt, head: f.sha(f.branch), then: 'implement', uncovered: [] });

test('a finished step that hands the card on records the branch for release', async (t) => {
  const finish = {
    stepDone: () => ({ stepDone: { step: 1, summary: 'built' } }),
    testsReady: (f, wt) => ({ testsReady: ready(f, wt) })
  };
  for (const [how, body] of Object.entries(finish)) {
    const { f, wt } = await working(t, { assigned: true });
    await f.hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: f.home, isGod: true });
    f.patch(how === 'stepDone' ? { steps: STEPS } : { tests: true });
    const r = f.hive.applyTaskMessage('god', 'task-patch', { id: f.id, ...body(f, wt), assignee: f.worker });
    assert.equal(f.card().assignee, f.worker, how + ': ' + JSON.stringify(r));
    assert.deepEqual(f.releases(), [f.holder], how);
  }
});

/** A testsReady of the holder whose base check is still running; settle ends the check. */
function baseCheck(f, wt) {
  let end;
  f.hive.setRedOnBaseDeps({ run: () => new Promise((resolve) => { end = resolve; }), deadlineMs: 600_000 });
  const signal = ready(f, wt);
  f.patch({ testsReady: signal });
  f.hive.checkRedOnBase(f.holder, f.id, signal);
  return async () => { end(null); await Promise.all([...f.hive.redOnBaseRuns]); };
}

test('a card handed on after its base check settles records the branch for release', async (t) => {
  const { f, wt } = await working(t, { assigned: true });
  const settle = baseCheck(f, wt);
  f.patch({ notes: 'still checking' });
  assert.deepEqual(f.releases(), [], 'the same worker holds it');
  await settle();
  assert.deepEqual(f.releases(), [], 'settled, still the same worker');
  f.set({ assignee: f.worker });
  assert.deepEqual(f.releases(), [f.holder]);
});

test('no ledger write can take a card from its holder without a release record', async (t) => {
  const writes = {
    'another assignee': (f) => ({ assignee: f.worker }),
    'no assignee': () => ({ assignee: '' }),
    'assignee and status': (f) => ({ assignee: f.worker, status: 'todo' })
  };
  for (const [why, fields] of Object.entries(writes)) {
    const { f } = await working(t);
    f.hive.writeTasks(f.hive.tasks().tasks.map((c) => (c.id === f.id ? { ...c, title: 'T2' } : c)));
    assert.deepEqual(f.releases(), [], why + ': a write that keeps the assignee records nothing');
    f.hive.writeTasks(f.hive.tasks().tasks.map((c) => (c.id === f.id ? { ...c, ...fields(f) } : c)));
    assert.deepEqual(f.releases(), [f.holder], why);
  }
});

test('a finished step the same worker continues leaves its branch in place', async (t) => {
  const { f, wt } = await working(t, { assigned: true });
  f.patch({ steps: STEPS });
  f.hive.applyTaskMessage(f.holder, 'task-patch', { id: f.id, stepDone: { step: 1, summary: 'built' } });
  assert.equal(f.card().stepsDone?.length, 1, 'the step is finished');
  const settle = baseCheck(f, wt);
  await settle();
  f.rest();
  await f.pass();
  assert.deepEqual(f.releases(), []);
  assert.equal(headName(wt), f.branch);
  // The same floor does record a real hand-over, so the empty list above is a decision.
  f.set({ assignee: f.worker });
  assert.deepEqual(f.releases(), [f.holder]);
});

test('a release waits while the finishing turn is still in the folder', async (t) => {
  const stays = { 'turn in the folder': (f, wt) => f.busy({ cwd: wt }), 'session still on this card': (f) => f.busy({ card: f.id }) };
  for (const [why, set] of Object.entries(stays)) {
    const { f, wt } = await released(t);
    set(f, wt);
    // A git first on PATH notes the folder it runs in, so the hive's own commits do not count.
    const ran = path.join(f.home, 'git-ran');
    const shim = path.join(f.home, 'shim');
    const was = process.env.PATH;
    put(shim, 'git', '#!/bin/sh\npwd >> "' + ran + '"\nPATH="' + was + '" exec git "$@"\n');
    fs.chmodSync(path.join(shim, 'git'), 0o755);
    const gitRanThere = () => fs.existsSync(ran) && read(ran).split('\n').includes(wt);
    process.env.PATH = shim + path.delimiter + was;
    try {
      await f.pass();
      assert.deepEqual(f.releases(), [f.holder], why + ': the record stays');
      assert.equal(gitRanThere(), false, why + ': the pass ran no git there');
      f.busy();
      await f.pass();
      assert.ok(gitRanThere(), 'the shim does see the harness git');
    } finally { process.env.PATH = was; }
    assert.equal(headName(wt), 'HEAD', why + ': freed once the turn is elsewhere');
  }
});

test('a release checks the folder again right before it detaches', async (t) => {
  for (const why of ['the turn enters the folder', 'a job is queued there']) {
    const { f, wt } = await released(t);
    dirty(wt);
    const undo = f.duringPark(why, wt);
    await f.pass();
    assertParked(f);
    assert.equal(headName(wt), f.branch, why + ': HEAD stays');
    assert.deepEqual(f.releases(), [f.holder], why + ': the record stays');
    undo();
    await f.pass();
    assert.equal(headName(wt), 'HEAD', why);
    assert.deepEqual(f.releases(), [], why);
  }
});

test('a release frees a clean branch once the turn is over and clears its record', async (t) => {
  for (const assigned of [false, true]) {
    const { f, wt } = await released(t, { assigned });
    const tip = f.sha(f.branch);
    f.rest();
    await f.pass();
    assert.equal(headName(wt), 'HEAD');
    assert.equal(f.sha(f.branch), tip);
    assert.ok(fs.existsSync(path.join(wt, 'README.md')), 'the folder stays');
    assert.equal(f.card().branchRelease, undefined);
  }
  assert.match(MAIN_POOL, /hive\.liftBranchHeldWaits\(\)[\s\S]{0,200}hive\.sweepBranchReleases\(\)/, 'the pool pass runs the sweep');
});

test('a start after the sweep moves the folder of a worker that is gone, ignored files and all', async (t) => {
  // The session ends before the sweep, or between the sweep and the start.
  for (const endsFirst of [true, false]) {
    for (const assigned of [false, true]) {
      const why = (endsFirst ? 'gone before the sweep' : 'gone after it') + (assigned ? ', assigned' : ', pool');
      const { f, wt } = await released(t, { assigned });
      fs.appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'), 'Library/\n');
      put(path.join(wt, 'Library'), 'cache', 'warm');
      const tip = f.sha(f.branch);
      assert.notEqual(tip, f.sha('main'), why + ': the branch has unmerged work');
      // An idle folder at the base, which the start would take if it did not look for the card's own first.
      git(f.repo, 'worktree', 'add', '-q', '--detach', path.join(path.dirname(path.dirname(wt)), 'aaa-idle', path.basename(wt) + '-idle-' + f.id), 'main');
      const end = () => { f.rest(); f.live.delete(f.holder); f.noSession(); };
      if (endsFirst) end(); else f.rest();
      await f.pass();
      end();
      f.set({ assignee: f.worker, status: 'doing' });
      const ctx = await f.start();
      assert.equal(headName(ctx.cwd), f.branch, why);
      assert.equal(f.sha(f.branch), tip, why);
      assert.equal(read(path.join(ctx.cwd, 'Library'), 'cache'), 'warm', why + ': the ignored file came along');
      assert.equal(fs.existsSync(wt), false, why + ': no folder is left behind');
    }
  }
});

test('a worker gone at one pass and mid-turn elsewhere at the next still frees the branch', async (t) => {
  const { f, wt } = await released(t);
  f.rest();
  f.live.delete(f.holder);
  f.noSession();
  await f.pass();
  f.busy();
  await f.pass();
  f.set({ assignee: f.worker, status: 'doing' });
  const ctx = await f.start();
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(headName(wt), 'HEAD', 'the live worker keeps its folder, detached');
});

test("a release parks a pool card's uncommitted files before it frees the branch", async (t) => {
  const { f, wt } = await released(t);
  dirty(wt);
  f.busy();
  await f.pass();
  assertParked(f);
  assert.equal(headName(wt), 'HEAD');
  assert.equal(read(wt, 'new-x.txt'), 'untracked x\n');
  assert.equal(f.card().branchRelease, undefined);
});

test("a release leaves an assigned card's uncommitted files for the keep or discard question", async (t) => {
  const { f, wt } = await released(t, { assigned: true });
  dirty(wt);
  f.busy();
  await f.pass();
  assertUntouched(wt, f.branch);
  assertNotParked(f);
  assert.equal(f.card().branchRelease, undefined);
  assert.equal(f.card().dirtyWorktreeWait, undefined, 'the sweep asks nothing');
  assert.equal(f.rows('branch-release-dropped').length, 1);
  await assert.rejects(f.start());
  assert.equal(f.card().dirtyWorktreeWait?.path, wt, 'the next start asks');
});

test('a release is dropped when its holder takes the card back', async (t) => {
  const { f, wt } = await released(t);
  f.set({ assignee: f.holder, status: 'doing' });
  assert.ok(!f.releases().includes(f.holder));
  f.busy();
  await f.pass();
  assert.equal(headName(wt), f.branch, 'its branch is left in place');
});

test('a pass leaves a card alone while its start is in progress', async (t) => {
  const { f, wt } = await released(t);
  f.busy();
  f.set({ assignee: f.worker, status: 'doing' });
  f.starting(f.worker, true);
  await f.pass();
  assert.equal(headName(wt), f.branch);
  assert.deepEqual(f.releases(), [f.holder]);
  f.starting(f.worker, false);
  await f.pass();
  assert.equal(headName(wt), 'HEAD');
  assert.deepEqual(f.releases(), []);
});

test("a refused claim keeps the earlier holder's release record", async (t) => {
  const { f, wt } = await released(t);
  f.set({ assignee: f.worker, status: 'doing' });
  await assertRefused(f, wt);
  f.giveBack();
  assert.ok(!f.card().assignee, 'the claim is given back');
  assert.deepEqual(f.releases(), [f.holder], 'the claimant never had the folder');
});

// Design review round 2 leftover: the rule above reads lastCloneRefusal, which must not outlive the start it is about.
test('an old start refusal does not hide a worker that did get the branch', async (t) => {
  const { f, wt } = await released(t);
  f.set({ assignee: f.worker, status: 'doing' });
  await assertRefused(f, wt);
  f.busy();
  await assertFreed(f, wt);
  assert.ok(f.hive.requeuePoolCard(f.id, 'back to the pool'));
  assert.deepEqual(f.releases(), [f.worker]);
});

test('a refused restart does not hide a worker that has the folder', async (t) => {
  const { f, wt } = await released(t, { assigned: true });
  f.busy();
  f.set({ assignee: f.worker, status: 'doing' });
  const { cwd } = await assertFreed(f, wt);
  dirty(cwd);
  f.patch({ dirtyWorktreeWait: { holder: f.worker, path: cwd, branch: f.branch, head: f.sha(f.branch), hash: await f.clone.dirtyHash(cwd), count: 1, deadHolder: false, own: true, since: '2027-01-01T00:00:00Z' } });
  f.record('discard');
  const end = f.job(f.worker, { cwd });
  await assert.rejects(f.start(), /discard was not applied/);
  end();
  f.set({ assignee: 'third', status: 'todo' });
  assert.deepEqual(f.releases(), [f.worker]);
});

/** A promise's result as [name], so a race can say who won. */
const named = (p, name) => p.then(() => name, () => name);

test('a start that enters while the sweep parks a folder waits for it', async (t) => {
  const enter = { start: (f) => f.start(), resident: async (f) => { const r = await f.hive.prepareResidentCard(f.worker); assert.ok(r.ok, r.error); return r; } };
  for (const [how, go] of Object.entries(enter)) {
    const { f, wt } = await released(t);
    dirty(wt);
    f.busy();
    f.set({ assignee: f.worker, status: 'doing' });
    const park = f.holdPark();
    const pass = f.pass();
    await park.held();
    // The start says it waits by asking the sweep's promise; without that it runs to its own end beside the park.
    const sweep = f.hive.branchReleaseSweep;
    const waits = new Promise((resolve) => { const then = sweep.then; sweep.then = (...a) => { resolve('waits'); return then.apply(sweep, a); }; });
    const start = go(f);
    const first = await Promise.race([waits, named(start, 'ended')]);
    await park.end();
    const [ctx] = await Promise.all([start, pass]);
    assert.equal(first, 'waits', how);
    assert.equal(headName(ctx.cwd), f.branch, how);
    assert.equal(headName(wt), 'HEAD', how);
    assertParked(f);
    assert.equal(f.card().dirtyWorktreeWait, undefined, how + ': no question is asked');
    assert.equal(f.card().branchRelease, undefined, how);
    assert.equal(f.rows('branch-release-dropped').length, 0, how);
  }
});

test('a sweep leaves every folder alone while a start parks one', async (t) => {
  const { f, wt } = await released(t);
  dirty(wt);
  // At rest, so the folder's processes are not asked: the start's own git there would hide the overlap.
  f.rest();
  f.set({ assignee: f.worker, status: 'doing' });
  const park = f.holdPark();
  const start = f.start();
  await park.held();
  await f.hive.sweepBranchReleases();
  const kept = f.releases();
  await park.end();
  const ctx = await start;
  assert.deepEqual(kept, [f.holder], 'the record stays');
  assert.equal(headName(ctx.cwd), f.branch);
  assert.equal(f.rows('branch-release-dropped').length, 0);
  assert.equal(f.rows('branch-released').length, 0, 'the start freed it');
  assertParked(f);
});

test('a holder session that names no process keeps the branch while a process cannot be read', async (t) => {
  const was = fs.readlinkSync;
  t.after(() => { fs.readlinkSync = was; });
  const { f, wt } = await released(t);
  f.hive.readProcs = () => [{ pid: 20, ppid: 1, pgid: 20, state: 'S', starttimeTicks: 1, argv: [] }];
  fs.readlinkSync = (p, ...rest) => {
    if (String(p).startsWith('/proc/20/')) throw Object.assign(new Error('no'), { code: 'EACCES' });
    return was(p, ...rest);
  };
  f.busy({ pid: null });
  await f.pass();
  assert.equal(headName(wt), f.branch);
  assert.deepEqual(f.releases(), [f.holder]);
  f.busy();
  await f.pass();
  assert.equal(headName(wt), 'HEAD', 'a process that is not its own holds nothing');
});

test('a release that cannot park or finds no folder is dropped with one log row', async (t) => {
  const cases = {
    'the folder is gone': { change: (f, wt) => git(f.repo, 'worktree', 'remove', wt) },
    'the folder is off the branch': { change: (_f, wt) => git(wt, 'switch', '-q', '--detach') },
    'the folder was answered keep': {
      change: async (f, wt) => {
        dirty(wt);
        const { dirtyHash } = f.clone;
        f.patch({ dirtyWorktreeKept: [{ path: wt, head: f.sha(f.branch), hash: await dirtyHash(wt) }] });
      },
      after: (f, wt) => { assertUntouched(wt, f.branch); assertNotParked(f); }
    },
    'the park fails': { change: (f, wt) => { dirty(wt); f.rejectCommits(); }, after: (f, wt) => assertUntouched(wt, f.branch) }
  };
  for (const [why, c] of Object.entries(cases)) {
    const { f, wt } = await released(t);
    f.busy();
    await c.change(f, wt);
    await f.pass();
    await f.pass();
    assert.equal(f.card().branchRelease, undefined, why);
    assert.equal(f.rows('branch-release-dropped').length, 1, why);
    c.after?.(f, wt);
  }
});

test('a release record survives a restart and waits for known facts', async (t) => {
  const { f, wt } = await released(t);
  const again = new HiveManager(() => f.home);
  again.isLive = (a) => f.live.has(a);
  again.agentAtRestSource = (a) => !f.turning.has(a);
  f.noSession();
  await f.pass(again);
  assert.deepEqual(f.releases(again), [f.holder]);
  assert.equal(headName(wt), f.branch);
  f.rest();
  await f.pass(again);
  assert.deepEqual(f.releases(again), []);
  assert.equal(headName(wt), 'HEAD');
});

test('a rename waits while an open card has a release record', async (t) => {
  const since = '2027-01-01T00:00:00.000Z';
  const f = F.floor(t);
  const card = (fields) => F.change(f.file.tasks, (v) => {
    v.tasks = v.tasks.filter((c) => c.id !== 'rel');
    v.tasks.push({ id: 'rel', status: 'todo', title: 'rel', handedOff: { by: F.OLD }, ...fields });
  });
  for (const fields of [{ branchRelease: [{ holder: F.OLD, since }] }, { branchHeldWait: { holder: F.OLD, path: '/x', branch: 'b', since } }]) {
    await F.ask(f);
    card(fields);
    const [r] = await F.run(f);
    assert.notEqual(r.result, 'renamed', JSON.stringify(r));
    assert.match(r.reason, /\brel\b/, 'the reason names the card');
  }
  card({});
  await F.ask(f);
  const [r] = await F.run(f);
  assert.equal(r.result, 'renamed', JSON.stringify(r));
});
