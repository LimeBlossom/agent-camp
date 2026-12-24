'use strict';

// Part 2 of 3 of done-archive-sweep-5368.test.cjs; the contract and shared fixture are in the first part and test-support/done-archive-sweep-5368-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');
const { reader, LOAD_TS, OLD, done, open, makeHive, liveTasks, archFile, archLines, seen, BASE, runHiveCard } = require('../test-support/done-archive-sweep-5368-fixture.cjs');

const WAIT_CJS = require.resolve('../test-support/wait.cjs');

test('crash 5: a reopen between the append and the rewrite keeps the card live, counted once, as reopened', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  await mgr.sweepDoneArchive({
    afterAppend: () => {
      // a second Camp instance writes tasks.json without our in-process lock
      const tasks = liveTasks(root).map((c) => c.id === 'old-a' ? { ...c, status: 'todo' } : c);
      fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
    }
  });
  const live = liveTasks(root);
  assert.equal(live.find((c) => c.id === 'old-a')?.status, 'todo');
  assert.ok(!live.some((c) => c.id === 'old-b'));
  const copies = seen(root).filter((c) => c.id === 'old-a');
  assert.equal(copies.length, 1);
  assert.equal(copies[0].status, 'todo');
});

test('crash 2: a torn final archive line is skipped by the reader and truncated before the next append', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  fs.writeFileSync(archFile(root), JSON.stringify(done('earlier')) + '\n{"id":"torn","sta');
  assert.deepEqual([...reader().readArchive(root).keys()], ['earlier']);
  await mgr.sweepDoneArchive();
  const lines = archLines(root);
  for (const l of lines) JSON.parse(l);
  assert.deepEqual(lines.map((l) => JSON.parse(l).id).sort(), ['earlier', 'old-a', 'old-b']);
});

/** Writers in a scratch dir, one process each: `run` appends every batch with the shipped appendArchiveLines. */
function appendRig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-append-'));
  const children = [];
  t.after(() => { for (const c of children) c.kill('SIGKILL'); rmTree(dir); });
  const file = path.join(dir, 'tasks-archive.jsonl');
  const run = (batches, opts) => {
    const script = `const fs = require('node:fs');
const { untilSync } = require(${JSON.stringify(WAIT_CJS)});
const { appendArchiveLines } = require(${JSON.stringify(LOAD_TS)})('src/main/doneArchive.ts');
for (const ids of ${JSON.stringify(batches)}) {
  const cards = ids.map((id) => ({ id, status: 'done', notes: 'n'.repeat(3000) }));
  appendArchiveLines(${JSON.stringify(file)}, cards, '${OLD}', { lockWaitMs: Infinity, ${opts} });
}`;
    const child = spawn(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
    children.push(child);
    const w = { child, code: undefined };
    w.exited = new Promise((res) => child.on('exit', (code, signal) => { w.code = signal ? `signal ${signal}` : code; res(w.code); }));
    w.mark = path.join(dir, 'tasks-archive.lock.wait.' + child.pid);
    return w;
  };
  const archived = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id);
  return { dir, file, run, archived };
}

test('crash 6: a second process appends nothing while the first is mid-append, then both batches land whole', async (t) => {
  const { dir, run, archived } = appendRig(t);
  const paused = path.join(dir, 'paused');
  const go = path.join(dir, 'go');
  const ids = (tag) => [0, 1, 2].map((i) => tag + '-' + i);
  // a stops under the lock, between its first and second line
  const a = run([ids('a')], `corruptLine: (line) => {
    if (JSON.parse(line).id === 'a-1') { fs.writeFileSync(${JSON.stringify(paused)}, ''); untilSync(() => fs.existsSync(${JSON.stringify(go)})); }
    return line;
  }`);
  await until(() => a.code !== undefined || fs.existsSync(paused));
  assert.equal(a.code, undefined, 'a is paused mid-append');

  // b's mark exists before its first retry; a later mtime is written only after a retry was refused
  const b = run([ids('b')], '');
  const markTime = () => fs.statSync(b.mark, { throwIfNoEntry: false })?.mtimeMs;
  let first;
  await until(() => {
    const now = markTime();
    first ??= now;
    return b.code !== undefined || (now !== undefined && now !== first);
  });
  assert.deepEqual(archived(), ['a-0'], 'b appended nothing while a holds the lock');
  assert.equal(b.code, undefined, 'b still waits');

  fs.writeFileSync(go, '');
  assert.deepEqual(await Promise.all([a.exited, b.exited]), [0, 0]);
  assert.deepEqual(archived(), [...ids('a'), ...ids('b')]);
});

test('crash 6: two processes parked on one lock append repeated batches with none lost or interleaved', async (t) => {
  const { file, run, archived } = appendRig(t);
  const { tryLock, unlock, lockFileFor } = require(LOAD_TS)('src/main/doneArchive.ts');
  const lock = lockFileFor(file);
  const batches = (tag) => [0, 1, 2, 3, 4].map((b) => Array.from({ length: 20 }, (_, i) => tag + '-' + b + '-' + i));

  assert.ok(tryLock(lock));
  const writers = [run(batches('a'), ''), run(batches('b'), '')];
  await until(() => writers.every((w) => w.code !== undefined || fs.existsSync(w.mark)));
  assert.deepEqual(writers.map((w) => w.code), [undefined, undefined], 'both wait for the lock');
  unlock(lock);
  assert.deepEqual(await Promise.all(writers.map((w) => w.exited)), [0, 0]);

  const got = archived();
  const want = [...batches('a'), ...batches('b')];
  assert.equal(got.length, 200);
  for (const batch of want) assert.deepEqual(got.slice(got.indexOf(batch[0]), got.indexOf(batch[0]) + batch.length), batch);
});

test('hive-card prefers the live copy, falls back to the archive, and tolerates a torn tail', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-card-root-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [open('shared', { title: 'live title' })] }));
  fs.writeFileSync(path.join(root, 'tasks-archive.jsonl'),
    JSON.stringify(done('shared', { title: 'archived title' })) + '\n' + JSON.stringify(done('arch-only', { title: 'only here' })) + '\n{"id":"to');
  const out = runHiveCard(t, root, ['shared', 'arch-only']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /# shared \[todo\] live title/);
  assert.doesNotMatch(out.stdout, /archived title/);
  assert.match(out.stdout, /# arch-only \[done\] only here/);
});

test('preload tasksSince after a sweep returns the removal and the older-in-archive count', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  const v0 = mgr.tasksSince(null);
  assert.ok(v0.ledger.tasks.some((c) => c.id === 'old-a'));
  await mgr.sweepDoneArchive();
  const v1 = mgr.tasksSince(v0.version);
  assert.notEqual(v1.unchanged, true);
  assert.ok(!v1.ledger.tasks.some((c) => c.id === 'old-a'), 'the swept card arrives as a removal');
  assert.equal(v1.olderInArchive, mgr.olderInArchiveCount());
  assert.ok(v1.olderInArchive >= 2);
});

// The lock wait is the knob crash 6 pins: a stalled live holder makes a bounded wait throw, an unbounded one outlasts it.
async function stalledHolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-stalled-'));
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { holder.kill('SIGKILL'); rmTree(dir); });
  const file = path.join(dir, 'tasks-archive.jsonl');
  const { lockFileFor } = require(LOAD_TS)('src/main/doneArchive.ts');
  fs.writeFileSync(lockFileFor(file), JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString() }));
  return { dir, file, holder };
}

test('lockWaitMs: a stalled live holder makes a bounded append throw and leaves no wait mark or archive line', async (t) => {
  const { dir, file } = await stalledHolder(t);
  const { appendArchiveLines, lockWaiting, lockFileFor } = require(LOAD_TS)('src/main/doneArchive.ts');
  assert.throws(() => appendArchiveLines(file, [{ id: 'x', status: 'done' }], OLD, { lockWaitMs: 50 }), /held by another process/);
  assert.equal(lockWaiting(lockFileFor(file), 50), false);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.wait.')), []);
  assert.ok(!fs.existsSync(file));
});

test('lockWaitMs: Infinity waits out a stalled holder and appends once it is gone', async (t) => {
  const { dir, file, holder } = await stalledHolder(t);
  const script = `const { appendArchiveLines } = require(${JSON.stringify(LOAD_TS)})('src/main/doneArchive.ts');
appendArchiveLines(${JSON.stringify(file)}, [{ id: 'late', status: 'done' }], '${OLD}', { lockWaitMs: Infinity });`;
  const waiter = spawn(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
  const exited = new Promise((res) => waiter.on('exit', (code, signal) => res(signal ? `signal ${signal}` : code)));
  t.after(() => waiter.kill('SIGKILL'));
  // wait on state: the waiter has announced itself, so it is inside the wait and has not given up
  await until(() => waiter.exitCode !== null || fs.readdirSync(dir).some((n) => n.includes('.wait.')));
  assert.equal(waiter.exitCode, null);
  holder.kill('SIGKILL');
  assert.equal(await exited, 0);
  assert.deepEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id), ['late']);
});
