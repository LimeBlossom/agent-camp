'use strict';

/** Card camp-low-disk-guard: a card whose start needs a new Unity checkout waits while the drive is low, and the typed
 *  wait on the card ends by itself. */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { git, commitFile, floor, cloneFolder, scratchRoot, HiveManager } = require('../test-support/pool-start-floor.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { UNREADABLE, diskFor, storeLevel } = require('../test-support/low-disk-fixture.cjs');
const { computeWaitingOn, isCardBlocked, waitLabel } = loadTs('src/shared/waitingOn.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { mergeOnlyHolds } = loadTs('src/shared/mergeOnly.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

const worktrees = (f) => git(f.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
/** Starts the floor's card on `who` whatever its waits say, as a start already under way does. */
const startCard = (f, who = f.worker) => f.hive.workerContextFor(f.hive.registry().agents[who], f.hiveRoot, false, f.card());
const isOpen = (f, who = f.worker) => openCards(who, f.hive.tasks().tasks).some((c) => c.id === f.id);

/** A Unity card refused a new checkout at 40 GB free. */
async function heldCard(t, opts) {
  const f = await floor(t, { unity: true, ...opts });
  const disk = diskFor(f.hive, 40);
  await assert.rejects(startCard(f), /free/i);
  assert.ok(f.card().lowDiskWait, 'the refused start left the wait');
  return { f, disk };
}

test('a new Unity checkout is held below the second limit', async (t) => {
  const { f } = await heldCard(t);
  assert.equal(worktrees(f), 1, 'no checkout was added');
  assert.equal(fs.existsSync(path.join(scratchRoot, f.worker, cloneFolder(f.repo, f.id))), false);
});

test('the kind of project is read from the commit to check out, not from the folder the repo is on', async (t) => {
  const f = await floor(t);
  const tmp = path.join(f.home, 'unity-branch');
  git(f.repo, 'worktree', 'add', '-q', '-b', f.branch, tmp);
  commitFile(tmp, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6\n');
  git(f.repo, 'worktree', 'remove', tmp);
  diskFor(f.hive, 40);
  await assert.rejects(startCard(f), /free/i);
});

test('a first start after launch is refused at 40 GB free though the file says ok', async (t) => {
  const f = await floor(t, { unity: true });
  diskFor(f.hive, 40, 'ok');
  await assert.rejects(startCard(f), /free/i);
  assert.equal(f.card().lowDiskWait.freeGb, 40);
});

test('a start goes through at 500 GB free though the file says hold', async (t) => {
  const f = await floor(t, { unity: true });
  diskFor(f.hive, 500, 'hold');
  assert.ok(fs.existsSync(path.join((await startCard(f)).cwd, 'ProjectSettings')));
});

test('between the limit and its margin a start waits only while a crossing is open', async (t) => {
  const f = await floor(t, { unity: true });
  diskFor(f.hive, 105, 'hold');
  await assert.rejects(startCard(f), /free/i);
  storeLevel(f.hiveRoot, 'ok');
  await startCard(f);
});

test('an unreadable reading at placement holds nothing', async (t) => {
  for (const [name, free] of UNREADABLE) {
    const f = await floor(t, { unity: true });
    diskFor(f.hive, free, 'hold');
    assert.ok((await startCard(f)).cwd, name);
    assert.equal(f.card().lowDiskWait, undefined, name);
  }
});

test('an existing checkout folder is reused below the second limit', async (t) => {
  const f = await floor(t, { unity: true });
  const wt = await f.ownWorktree();
  diskFor(f.hive, 40);
  assert.equal((await startCard(f)).cwd, wt);
});

test('a new checkout of a non-Unity repo goes through below the second limit', async (t) => {
  const f = await floor(t);
  diskFor(f.hive, 40);
  assert.ok(fs.existsSync(path.join((await startCard(f)).cwd, 'README.md')));
});

test('a failing ls-tree does not hold the checkout', async (t) => {
  const f = await floor(t, { unity: true });
  diskFor(f.hive, 40);
  const bin = makeTempDir(t, 'md-low-disk-git-');
  const calls = path.join(bin, 'calls');
  const real = process.env.PATH.split(path.delimiter).map((d) => path.join(d, 'git')).find((p) => fs.existsSync(p));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case " $* " in *" ls-tree "*ProjectVersion.txt*) echo x >> '${calls}'; echo 'fatal: bad object' >&2; exit 128;; esac
exec '${real}' "$@"
`, { mode: 0o755 });
  const PATH = process.env.PATH;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = bin + path.delimiter + PATH;
  assert.ok((await startCard(f)).cwd);
  assert.ok(fs.existsSync(calls), 'the checkout asked git ls-tree');
});

test('disabling the guard while held lets the next Unity checkout through', async (t) => {
  const { f, disk } = await heldCard(t);
  storeLevel(f.hiveRoot, 'hold');
  disk.lowDisk = { enabled: false };
  assert.ok((await startCard(f)).cwd);
});

test('a restart after disabling the guard leaves no hold and no wait', async (t) => {
  const { f } = await heldCard(t);
  storeLevel(f.hiveRoot, 'hold');
  const next = new HiveManager(() => f.home);
  diskFor(next, 40).lowDisk = { enabled: false };
  await next.liftLowDiskWaits();
  assert.equal(f.card(next).lowDiskWait, undefined);
  assert.ok((await f.start(next)).cwd);
});

test('a held start records lowDiskWait once, mails nobody and never sets cloneHolds', async (t) => {
  const { f, disk } = await heldCard(t);
  const { lowDiskWait } = f.card();
  const { since, ...rest } = lowDiskWait;
  assert.deepEqual(rest, { repo: f.repo, holder: f.worker, freeGb: 40, limitGb: 100 });
  assert.ok(Number.isFinite(Date.parse(since)));
  disk.free = 39;
  await assert.rejects(startCard(f), /free/i);
  assert.deepEqual(f.card().lowDiskWait, lowDiskWait);
  assert.equal(f.bossMail(), 0);
  assert.equal(f.hive.cloneHolds.has(f.worker), false);
});

test('a held start of an assigned card records lowDiskWait', async (t) => {
  const { f } = await heldCard(t, { assigned: true });
  assert.equal(f.card().lowDiskWait.holder, f.worker);
  assert.equal(f.bossMail(), 0);
});

const wait = { repo: '/repo', holder: 'w1', freeGb: 40, limitGb: 100, since: '2026-12-28T06:00:00Z' };
const poolCard = (extra) => ({ id: 'c1', title: 'c1', status: 'todo', assignment: 'pool', dependsOn: [], priority: 'high', project: 'Game', kind: 'code', createdAt: wait.since, ...extra });
const worker = { id: 'w1', dormant: false, restorable: true, live: true, idle: true, startInFlight: false, onHold: false, quotaHeld: false, wakingMail: false, role: 'Developer', kinds: ['code'], projects: ['Game'], needs: [] };
const claim = (card) => planPoolClaim([card], { workers: [worker] });

test('a card with lowDiskWait is blocked in openCards and skipped by the pool', () => {
  const held = poolCard({ lowDiskWait: wait });
  const entry = computeWaitingOn(held, [held]).find((w) => w.kind === 'low-disk');
  assert.ok(entry);
  assert.match(waitLabel(entry), /disk/);
  assert.equal(isCardBlocked(held, [held]), true);
  assert.equal(claim(poolCard())?.cardId, 'c1', 'claimable without the wait');
  assert.equal(claim(held), null);
  const assigned = poolCard({ assignment: undefined, assignee: 'w1', lowDiskWait: wait });
  assert.deepEqual(openCards('w1', [assigned]), []);
});

test('merge-only still holds a new card that carries lowDiskWait', () => {
  const held = poolCard({ lowDiskWait: wait });
  assert.equal(isCardBlocked(held, [held]), true);
  assert.equal(mergeOnlyHolds(true, held), true);
});

test('lowDiskWait clears on recovery, on an unreadable reading and when disabled', async (t) => {
  const { f, disk } = await heldCard(t);
  const { lowDiskWait } = f.card();
  const ends = [['recovery', () => { disk.free = 500; }], ...UNREADABLE.map(([name, free]) => [name, () => { disk.free = free; }]), ['disabled', () => { disk.lowDisk = { enabled: false }; }]];
  for (const [name, end] of ends) {
    Object.assign(disk, { free: 40, lowDisk: {} });
    f.set({ lowDiskWait });
    await f.hive.liftLowDiskWaits();
    assert.deepEqual(f.card().lowDiskWait, lowDiskWait, `kept while low, before ${name}`);
    end();
    await f.hive.liftLowDiskWaits();
    assert.equal(f.card().lowDiskWait, undefined, name);
  }
});

test('an assigned card is open again once lowDiskWait clears', async (t) => {
  const { f, disk } = await heldCard(t, { assigned: true });
  assert.equal(isOpen(f), false);
  disk.free = 500;
  await f.hive.liftLowDiskWaits();
  assert.equal(isOpen(f), true);
  assert.ok((await f.start()).cwd.startsWith(path.join(scratchRoot, f.worker, cloneFolder(f.repo, f.id))));
});

test('a pool card is claimable again once lowDiskWait clears', async (t) => {
  const { f, disk } = await heldCard(t);
  f.set({ status: 'todo', assignee: undefined });
  const plan = () => planPoolClaim(f.hive.tasks().tasks, { workers: [{ ...worker, id: f.worker, projects: ['TestProj'] }] });
  assert.equal(plan(), null);
  disk.free = 500;
  await f.hive.liftLowDiskWaits();
  assert.equal(plan()?.cardId, f.id);
});

test('a closed card loses lowDiskWait and is not started', async (t) => {
  const { f } = await heldCard(t);
  f.set({ status: 'done' });
  await f.hive.liftLowDiskWaits();
  assert.equal(f.card().lowDiskWait, undefined);
  assert.equal(f.card().status, 'done');
  assert.equal(isOpen(f), false);
});

test('a reopened card carries no old lowDiskWait', async (t) => {
  const { f } = await heldCard(t, { assigned: true });
  f.set({ status: 'done' });
  await f.hive.liftLowDiskWaits();
  f.set({ status: 'todo' });
  assert.equal(f.card().lowDiskWait, undefined);
  assert.equal(isOpen(f), true);
});

test('a parked card keeps waitingOn when lowDiskWait clears', async (t) => {
  const { f, disk } = await heldCard(t);
  const workerWait = { kind: 'restart' };
  f.set({ workerWait });
  disk.free = 500;
  await f.hive.liftLowDiskWaits();
  assert.equal(f.card().lowDiskWait, undefined);
  assert.deepEqual(f.card().workerWait, workerWait);
  assert.equal(f.blocked(), true);
});

test('a reassigned card loses the lowDiskWait of its old holder', async (t) => {
  const { f } = await heldCard(t, { assigned: true });
  f.set({ assignee: f.holder });
  await f.hive.liftLowDiskWaits();
  assert.equal(f.card().lowDiskWait, undefined);
  await assert.rejects(startCard(f, f.holder), /free/i);
  assert.equal(f.card().lowDiskWait.holder, f.holder, 'the new owner records its own wait');
  const wt = await f.worktree(f.holder, { dir: cloneFolder(f.repo, f.id) });
  assert.equal((await startCard(f, f.holder)).cwd, wt, 'an existing folder goes through');
});

test('an unassigned pool card keeps lowDiskWait while space is low', async (t) => {
  const { f } = await heldCard(t);
  f.set({ status: 'todo', assignee: undefined });
  await f.hive.liftLowDiskWaits();
  assert.ok(f.card().lowDiskWait);
});

test('a held card moved to a non-Unity repo starts while space is still low', async (t) => {
  const { f } = await heldCard(t, { assigned: true });
  const plain = path.join(f.home, 'plain');
  fs.mkdirSync(plain);
  git(plain, 'init', '-q', '-b', 'main');
  commitFile(plain, 'plain.txt', 'plain\n');
  const file = path.join(f.hiveRoot, 'projects.json');
  fs.writeFileSync(file, JSON.stringify([...JSON.parse(fs.readFileSync(file, 'utf8')), { name: 'Plain', repo: plain, base: 'main' }]));
  f.set({ project: 'Plain' });
  await f.hive.liftLowDiskWaits();
  assert.equal(f.card().lowDiskWait, undefined);
  assert.ok(fs.existsSync(path.join((await f.start()).cwd, 'plain.txt')));
});

test('a successful start leaves no lowDiskWait', async (t) => {
  const { f, disk } = await heldCard(t);
  disk.free = 500;
  await startCard(f);
  assert.equal(f.card().lowDiskWait, undefined);
});
