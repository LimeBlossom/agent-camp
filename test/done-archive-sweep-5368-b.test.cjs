'use strict';

// Part 2 of 3 of done-archive-sweep-5368.test.cjs; the contract and shared fixture are in the first part and test-support/done-archive-sweep-5368-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const { reader, LOAD_TS, OLD, done, open, makeHive, liveTasks, archFile, archLines, seen, BASE, runHiveCard } = require('../test-support/done-archive-sweep-5368-fixture.cjs');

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

test('crash 6: two processes appending at once never interleave or tear a line', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-append-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const script = (tag) => `const { appendArchiveLines } = require(${JSON.stringify(LOAD_TS)})('src/main/doneArchive.ts');
for (let i = 0; i < 200; i++) appendArchiveLines(${JSON.stringify(file)}, [{ id: '${tag}-' + i, status: 'done', notes: 'n'.repeat(3000) }], '${OLD}', { lockWaitMs: Infinity });`;
  const run = (tag) => new Promise((res) => {
    const c = spawn(process.execPath, ['-e', script(tag)], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
    c.on('exit', (code, signal) => res(signal ? `signal ${signal}` : code));
  });
  const codes = await Promise.all([run('a'), run('b')]);
  assert.deepEqual(codes, [0, 0]);
  const ids = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id);
  assert.equal(ids.length, 400);
  assert.equal(new Set(ids).size, 400);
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
  while (!fs.readdirSync(dir).some((n) => n.includes('.wait.'))) await new Promise((r) => setImmediate(r));
  assert.equal(waiter.exitCode, null);
  holder.kill('SIGKILL');
  assert.equal(await exited, 0);
  assert.deepEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id), ['late']);
});
