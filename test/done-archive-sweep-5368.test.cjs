'use strict';

/**
 * Card 5368: the sweep, its locks and order, the one-time migration, restore on
 * touch, and the readers outside Camp (hive-card, orient classing, protocol text).
 * Design: hive/research/task-20261212070727-5368/design.md, crash tests 1-10.
 *
 * API the cases pin (src/main/doneArchive.ts and HiveManager):
 *   doneArchive.DoneArchiveIndex(file): refresh(), get(id), ids(), stats { fullBuilds, incrementalReads }
 *   doneArchive.appendArchiveLines(file, cards, archivedAt): torn tail repaired first, one write() per line on O_APPEND
 *   doneArchive.ARCHIVE_LOCK === 'tasks-archive.lock' ({pid, startedAt}, created O_EXCL, stale when pid is gone)
 *   hive.sweepDoneArchive({ now?, afterAppend? }) -> { moved, live, pinned, skipped? }   (afterAppend: test seam after step 2)
 *   hive.migrateDoneArchive({ now?, corruptLine?, duringVerify? }) -> { ok, backup, moved, firstMismatch? }
 *   hive.archivedCard(id): read-only lookup, no restore; hive.olderInArchiveCount(): archive ids minus live ids
 *   hive.patchTask / addTask on an archived id: restore (restoredAt stamped, doneAt untouched), then act
 *   hive.migrateDoneArchive({ onFsync? }): onFsync(path) is called for each fsync (backup, archive, tasks.json, hive dir)
 *   hive.tasksSince(v).olderInArchive: the "N older in archive" count line, beside ledger
 *   rework (applyRework, the send-back path) and askRelay.writeAskAnswer/applyAskAnswers on an archived id: restore, then act
 *   doneArchiveRead.newlyDoneSlackCards(tasks, baseline, notified): the Slack done poll's pick; a restored done card is not new
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const archive = () => loadTs('src/main/doneArchive.ts');
const plan = () => loadTs('src/shared/doneArchivePlan.ts');
const reader = () => loadTs('src/shared/doneArchiveRead.ts');
const LOAD_TS = path.join(__dirname, '..', 'test-support', 'load-ts.cjs');

const HOUR = 3_600_000;
const OLD = '2026-12-01T00:00:00.000Z';
const done = (id, extra = {}) => ({ id, title: 'title ' + id, status: 'done', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: OLD, doneAt: OLD, ...extra });
const open = (id, extra = {}) => ({ id, title: 'title ' + id, status: 'todo', createdAt: OLD, ...extra });

function makeHive(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-'));
  t.after(() => rmTree(home));
  const mgr = new HiveManager(() => home);
  const root = mgr.root();
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }, null, 2));
  const logs = [];
  const appendLog = mgr.appendLog.bind(mgr);
  mgr.appendLog = (row) => { logs.push(row); appendLog(row); };
  return { mgr, root, logs };
}
const liveTasks = (root) => JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')).tasks;
const liveIds = (root) => liveTasks(root).map((c) => c.id).sort();
const archFile = (root) => path.join(root, 'tasks-archive.jsonl');
const archLines = (root) => fs.existsSync(archFile(root)) ? fs.readFileSync(archFile(root), 'utf8').split('\n').filter(Boolean) : [];
const seen = (root) => plan().mergeLiveAndArchive(liveTasks(root), reader().readArchive(root).values());

const BASE = () => [open('o1', { dependsOn: ['pinned'] }), done('pinned'), done('old-a'), done('old-b', { notes: 'x'.repeat(500) }), done('recent', { doneAt: new Date().toISOString() })];

// ── sweep and atomic order ──────────────────────────────────────────────────

test('a sweep moves old unpinned done cards to the archive and logs moved and pinned counts', async (t) => {
  const { mgr, root, logs } = makeHive(t, BASE());
  const r = await mgr.sweepDoneArchive();
  assert.equal(r.moved, 2);
  assert.deepEqual(liveIds(root), ['o1', 'pinned', 'recent']);
  const arch = reader().readArchive(root);
  assert.deepEqual([...arch.keys()].sort(), ['old-a', 'old-b']);
  assert.equal(arch.get('old-b').notes, 'x'.repeat(500));
  assert.equal(typeof arch.get('old-a').archivedAt, 'string');
  const row = logs.find((l) => l.kind === 'ledger-archive');
  assert.ok(row, 'a ledger-archive log row');
  assert.equal(row.moved, 2);
  assert.equal(row.pinned.dependsOn, 1);
});

test('crash 1: a throw after the append leaves the card in both files, readers see it once, the next sweep leaves no live copy', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  const before = fs.readFileSync(path.join(root, 'tasks.json'), 'utf8');
  await assert.rejects(async () => mgr.sweepDoneArchive({ afterAppend: () => { throw new Error('simulated crash'); } }));
  assert.equal(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8'), before);
  assert.equal(seen(root).filter((c) => c.id === 'old-a').length, 1);
  assert.equal(mgr.olderInArchiveCount(), 0, 'a card still live is not counted as older in archive');
  await mgr.sweepDoneArchive();
  assert.ok(!liveIds(root).includes('old-a'));
  assert.equal(seen(root).filter((c) => c.id === 'old-a').length, 1);
  assert.equal(mgr.olderInArchiveCount(), 2);
});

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

test('crash 4: the index extends from its last offset on append and rebuilds when the inode changes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-idx-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const { DoneArchiveIndex, appendArchiveLines } = archive();
  appendArchiveLines(file, [done('a'), done('b')], OLD);
  const idx = new DoneArchiveIndex(file);
  idx.refresh();
  assert.equal(idx.stats.fullBuilds, 1);
  appendArchiveLines(file, [done('c', { title: 'c1' })], OLD);
  idx.refresh();
  assert.equal(idx.stats.fullBuilds, 1, 'an append is read incrementally');
  assert.equal(idx.get('c').title, 'c1');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(done('z')) + '\n');
  fs.renameSync(tmp, file);
  idx.refresh();
  assert.equal(idx.stats.fullBuilds, 2, 'a new inode rebuilds');
  assert.deepEqual(idx.ids(), ['z']);
});

test('crash 6b: a lock file is never visible empty or half-written while a process takes it', async (t) => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lock-vis-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const lock = path.join(dir, archive().ARCHIVE_LOCK);
  const script = `const load = require('./test-support/load-ts.cjs'); const { appendArchiveLines } = load('src/main/doneArchive.ts');
for (let i = 0; i < 300; i++) appendArchiveLines(${JSON.stringify(file)}, [{ id: 'x-' + i, status: 'done' }], '${OLD}');`;
  const child = spawn(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
  let done = false;
  const exited = new Promise((res) => child.on('exit', (c) => { done = true; res(c); }));
  let seen = 0, bad = 0;
  const deadline = Date.now() + 60_000;
  t.after(() => child.kill());
  while (!done) {
    // Yield every pass and stop at a deadline: a child that dies holding the lock must fail, not hang the test.
    await new Promise((r) => setImmediate(r));
    assert.ok(Date.now() < deadline, 'child did not finish within 60s');
    let body;
    try { body = fs.readFileSync(lock, 'utf8'); } catch { continue; }
    seen++;
    try { if (typeof JSON.parse(body).pid !== 'number') bad++; } catch { bad++; }
  }
  assert.equal(await exited, 0);
  assert.ok(seen > 0, 'the lock was observed at least once');
  assert.equal(bad, 0, 'every observed lock body is complete JSON with a pid');
});

test('stale wait mark of a live (pid-reused) process does not stall appends', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-mark-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => live.kill());
  const file = path.join(dir, 'tasks-archive.jsonl');
  const mark = path.join(dir, archive().ARCHIVE_LOCK + '.wait.' + live.pid);
  fs.writeFileSync(mark, '');
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(mark, old, old);
  const t0 = Date.now();
  archive().appendArchiveLines(file, [done('m1')], OLD);
  assert.ok(Date.now() - t0 < 500, 'append did not spin on the stale mark: ' + (Date.now() - t0) + 'ms');
  assert.ok(!fs.existsSync(mark), 'the stale mark is cleaned');
});

test('concurrent takeover of a stale lock never loses a line', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-take-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const lock = path.join(dir, archive().ARCHIVE_LOCK);
  const dead = spawnSync(process.execPath, ['-e', '0']);
  const deadPid = (() => { const c = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']); return Number(c.stdout.toString()); })();
  const script = (tag) => `const load = require('./test-support/load-ts.cjs'); const { appendArchiveLines } = load('src/main/doneArchive.ts');
while (!require('fs').existsSync(${JSON.stringify(path.join(dir, 'go'))})) {}
for (let i = 0; i < 40; i++) appendArchiveLines(${JSON.stringify(file)}, [{ id: '${tag}-' + i, status: 'done' }], '${OLD}');`;
  for (let round = 0; round < 3; round++) {
    fs.rmSync(file, { force: true });
    fs.rmSync(path.join(dir, 'go'), { force: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }));
    const kids = ['a', 'b', 'c', 'd'].map((tag) => new Promise((res) => {
      const c = spawn(process.execPath, ['-e', script(tag)], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
      t.after(() => c.kill());
      c.on('exit', res);
    }));
    await new Promise((r) => setTimeout(r, 1500));
    fs.writeFileSync(path.join(dir, 'go'), '');
    const codes = await Promise.race([Promise.all(kids), new Promise((_, rej) => setTimeout(() => rej(new Error('children hung')), 90_000))]);
    assert.deepEqual(codes, [0, 0, 0, 0]);
    const ids = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
    assert.equal(new Set(ids).size, 160, 'round ' + round + ': every line landed once');
  }
});

test('tryLock falls back to exclusive create when hard links are unsupported', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-nolink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = fs.linkSync;
  fs.linkSync = () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
  t.after(() => { fs.linkSync = real; });
  const a = archive();
  const lock = path.join(dir, a.ARCHIVE_LOCK);
  assert.equal(a.tryLock(lock), true);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.pid);
  a.unlock(lock);
  a.appendArchiveLines(path.join(dir, 'tasks-archive.jsonl'), [done('n1')], OLD);
  assert.ok(fs.readFileSync(path.join(dir, 'tasks-archive.jsonl'), 'utf8').includes('n1'));
});

// ── second Camp instance ────────────────────────────────────────────────────

test('crash 6: a live lock from another process skips the sweep; a stale lock is taken', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => holder.kill());
  const lock = path.join(root, archive().ARCHIVE_LOCK);
  fs.writeFileSync(lock, JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString() }));
  const skipped = await mgr.sweepDoneArchive();
  assert.equal(skipped.skipped, 'locked');
  assert.equal(archLines(root).length, 0);
  holder.kill();
  await new Promise((res) => holder.once('exit', res));
  const r = await mgr.sweepDoneArchive();
  assert.equal(r.moved, 2);
  assert.ok(!fs.existsSync(lock), 'the lock is released after the sweep');
});

test('crash 6: two processes appending at once never interleave or tear a line', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-append-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const script = (tag) => `const { appendArchiveLines } = require(${JSON.stringify(LOAD_TS)})('src/main/doneArchive.ts');
for (let i = 0; i < 200; i++) appendArchiveLines(${JSON.stringify(file)}, [{ id: '${tag}-' + i, status: 'done', notes: 'n'.repeat(3000) }], '${OLD}');`;
  const run = (tag) => new Promise((res) => {
    const c = spawn(process.execPath, ['-e', script(tag)], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
    c.on('exit', res);
  });
  const codes = await Promise.all([run('a'), run('b')]);
  assert.deepEqual(codes, [0, 0]);
  const ids = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id);
  assert.equal(ids.length, 400);
  assert.equal(new Set(ids).size, 400);
});

test('crash 6d: a stale wait mark (waiter SIGKILLed, pid reused by a live process) does not stall appends', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-stalemark-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const mark = path.join(dir, `tasks-archive.lock.wait.${process.ppid}`); // a live pid that is not us
  fs.writeFileSync(mark, '');
  const old = (Date.now() - 60_000) / 1000;
  fs.utimesSync(mark, old, old);
  const { appendArchiveLines } = archive();
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) appendArchiveLines(file, [done('s' + i)], OLD);
  assert.ok(Date.now() - t0 < 500, `appends took ${Date.now() - t0} ms: yielded to a dead waiter's mark`);
  assert.equal(fs.existsSync(mark), false, 'stale mark removed');
});

test('crash 6c: a waiting process (production lockWaiting) gets the lock within a few appends of a greedy writer (handoff, not luck)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-handoff-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const lock = path.join(dir, 'tasks-archive.lock');
  const report = path.join(dir, 'report.json');
  const got = path.join(dir, 'got');
  const started = path.join(dir, 'started');
  const CAP = 3000;
  const ROUNDS = 5;
  const MAX_APPENDS_PER_ROUND = 8;
  fs.writeFileSync(got, '-1');
  fs.writeFileSync(started, '-1');
  const req = `require(${JSON.stringify(LOAD_TS)})('src/main/doneArchive.ts')`;
  // The waiter calls the production lockWaiting (wait mark, poll) and reports when it has the lock.
  const waiter = `const { lockWaiting, unlock } = ${req}; const fs = require('fs');
while (!fs.existsSync(${JSON.stringify(file)})) {}
for (let i = 0; i < ${ROUNDS}; i++) {
  fs.writeFileSync(${JSON.stringify(started)}, String(i));
  if (!lockWaiting(${JSON.stringify(lock)}, 20000)) process.exit(3);
  fs.writeFileSync(${JSON.stringify(got)}, String(i));
  unlock(${JSON.stringify(lock)});
}`;
  // Greedy: appends back to back (the checks run in onFsync, under the lock, so no gap opens between appends) and counts
  // the appends that finish after the waiter began a round and before it got the lock (the waiter's own mark is not read).
  const greedy = `const { appendArchiveLines } = ${req}; const fs = require('fs');
let marked = 0, n = 0, stop = false;
const onFsync = () => {
  const num = (f) => { const v = parseInt(fs.readFileSync(f, 'utf8'), 10); return Number.isNaN(v) ? null : v; };
  const s = num(${JSON.stringify(started)}), g = num(${JSON.stringify(got)});
  if (s !== null && g !== null && s > g) marked++;
  if (g === ${ROUNDS - 1}) stop = true;
};
while (!stop && n < ${CAP}) { appendArchiveLines(${JSON.stringify(file)}, [{ id: 'g-' + n, status: 'done', notes: 'n'.repeat(30000) }], '${OLD}', { onFsync }); n++; }
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ n, marked }));`;
  const run = (src) => new Promise((res) => {
    const c = spawn(process.execPath, ['-e', src], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
    c.on('exit', res);
  });
  const codes = await Promise.all([run(greedy), run(waiter)]);
  assert.deepEqual(codes, [0, 0]);
  const { n, marked } = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.ok(n < CAP, 'the waiter got the lock before the greedy writer hit its cap');
  assert.ok(marked <= ROUNDS * MAX_APPENDS_PER_ROUND, `${marked} appends finished while the waiter was waiting over ${ROUNDS} rounds (max ${MAX_APPENDS_PER_ROUND} each)`);
});

// ── migration ───────────────────────────────────────────────────────────────

test('crash 3: migration keeps a byte-equal backup and live + archived-only equals the original, ids equal', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  const original = fs.readFileSync(path.join(root, 'tasks.json'));
  const r = await mgr.migrateDoneArchive();
  assert.equal(r.ok, true);
  assert.ok(fs.readFileSync(r.backup).equals(original), 'backup bytes match');
  const arch = reader().readArchive(root);
  const live = liveIds(root);
  const archivedOnly = [...arch.keys()].filter((id) => !live.includes(id));
  assert.equal(live.length + archivedOnly.length, BASE().length);
  assert.deepEqual([...live, ...archivedOnly].sort(), BASE().map((c) => c.id).sort());
  // Compare with the seeded file, not a second BASE(): BASE() stamps 'recent' with the current time.
  for (const card of JSON.parse(original.toString('utf8')).tasks) {
    const got = live.includes(card.id) ? liveTasks(root).find((c) => c.id === card.id) : (({ archivedAt, ...rest }) => rest)(arch.get(card.id));
    assert.equal(plan().canonicalHash(got), plan().canonicalHash(card), card.id);
  }
});

test('crash 8: verify catches a lossy archive line and restores tasks.json and the archive size', async (t) => {
  const { mgr, root, logs } = makeHive(t, BASE());
  fs.writeFileSync(archFile(root), JSON.stringify(done('earlier')) + '\n');
  const preSize = fs.statSync(archFile(root)).size;
  const original = fs.readFileSync(path.join(root, 'tasks.json'), 'utf8');
  const r = await mgr.migrateDoneArchive({
    corruptLine: (l) => { const c = JSON.parse(l); if (c.id === 'old-b') delete c.notes; return JSON.stringify(c); }
  });
  assert.equal(r.ok, false);
  assert.equal(r.firstMismatch, 'old-b');
  assert.equal(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8'), original);
  assert.equal(fs.statSync(archFile(root)).size, preSize);
  assert.ok(logs.some((l) => l.kind === 'ledger-archive-failed' && l.id === 'old-b'));
  const later = await mgr.sweepDoneArchive();
  assert.equal(later.skipped, 'disabled', 'sweeps stay off until the next Camp start');
});

test('crash 7: a patch arriving during a failed verify lands after the restore, on the restored ledger', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  const original = liveTasks(root);
  let patched;
  const r = await mgr.migrateDoneArchive({
    corruptLine: (l) => { const c = JSON.parse(l); if (c.id === 'old-a') c.title = 'lossy'; return JSON.stringify(c); },
    duringVerify: () => { patched = mgr.patchTask('o1', { notes: 'patched during verify' }); }
  });
  assert.equal(r.ok, false);
  assert.notEqual(patched, false);
  const after = liveTasks(root);
  assert.deepEqual(after.map((c) => c.id).sort(), original.map((c) => c.id).sort());
  assert.match(String(after.find((c) => c.id === 'o1').notes), /patched during verify/);
  for (const c of original.filter((c) => c.id !== 'o1')) assert.deepEqual(after.find((x) => x.id === c.id), c);
  assert.equal(archLines(root).length, 0, 'the archive is truncated back to its pre-sweep size (absent = 0)');
});

// ── restore on touch ────────────────────────────────────────────────────────

async function swept(t, extra = []) {
  const h = makeHive(t, [...BASE(), { id: 'no-done', title: 'no doneAt', status: 'done', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: OLD }, ...extra]);
  await h.mgr.sweepDoneArchive();
  assert.ok(!liveIds(h.root).includes('old-a') && !liveIds(h.root).includes('no-done'), 'precondition: archived');
  return h;
}

test('crash 9: a notes-only patch on archived cards with and without doneAt restores them; restoredAt set, doneAt untouched, neither eligible for a window', async (t) => {
  const { mgr, root } = await swept(t);
  assert.equal(mgr.patchTask('old-a', { notes: 'touched' }), true);
  assert.equal(mgr.patchTask('no-done', { notes: 'touched' }), true);
  const live = liveTasks(root);
  const a = live.find((c) => c.id === 'old-a');
  const n = live.find((c) => c.id === 'no-done');
  assert.ok(a && n, 'both restored live');
  assert.equal(a.doneAt, OLD);
  assert.equal(n.doneAt, undefined);
  assert.equal(a.status, 'done');
  for (const c of [a, n]) assert.ok(Date.now() - Date.parse(c.restoredAt) < HOUR, 'restoredAt is now');
  assert.deepEqual(plan().planArchiveSweep(live, { now: Date.now() + HOUR, recentDoneHours: 24 }).move.filter((id) => id === 'old-a' || id === 'no-done'), []);
  assert.deepEqual(plan().planArchiveSweep(live, { now: Date.now() + 25 * HOUR, recentDoneHours: 24 }).move.filter((id) => id === 'old-a' || id === 'no-done').sort(), ['no-done', 'old-a']);
  assert.equal(seen(root).filter((c) => c.id === 'old-a').length, 1);
});

test('crash 10: reopening an archived card returns it to todo live; hive-card and the count rule show the live copy once', async (t) => {
  const { mgr, root } = await swept(t);
  assert.equal(mgr.patchTask('old-a', { status: 'todo' }), true);
  const copies = seen(root).filter((c) => c.id === 'old-a');
  assert.equal(copies.length, 1);
  assert.equal(copies[0].status, 'todo');
  const out = runHiveCard(t, root, ['old-a']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /# old-a \[todo\]/);
  assert.equal(mgr.olderInArchiveCount(), 2, 'old-b and no-done only');
});

test('addTask refuses an id that is taken in the archive', async (t) => {
  const { mgr, root } = await swept(t);
  assert.equal(mgr.addTask(open('old-a')), false);
  assert.ok(!liveIds(root).includes('old-a'));
});

test('a new card depending on an archived card restores it, so the dependency is met', async (t) => {
  const { mgr, root } = await swept(t);
  assert.equal(mgr.addTask(open('needs-old', { dependsOn: ['old-a'] })), true);
  const live = liveTasks(root);
  assert.equal(live.find((c) => c.id === 'old-a')?.status, 'done');
  const { getUnmetDependencies } = loadTs('src/shared/taskDeps.ts');
  assert.deepEqual(getUnmetDependencies(live.find((c) => c.id === 'needs-old'), live), []);
});

test('parking an open card on an archived card restores it so the release check sees it done', async (t) => {
  const { mgr, root } = await swept(t);
  mgr.patchTask('o1', { waitingOn: { kind: 'card', id: 'old-b' } });
  assert.equal(liveTasks(root).find((c) => c.id === 'old-b')?.status, 'done');
});

test('archivedCard looks an archived card up without restoring it', async (t) => {
  const { mgr, root } = await swept(t);
  assert.equal(mgr.archivedCard('old-b')?.title, 'title old-b');
  assert.ok(!liveIds(root).includes('old-b'));
  assert.equal(mgr.archivedCard('nope'), undefined);
});

// ── readers outside Camp ────────────────────────────────────────────────────

function runHiveCard(t, root, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-card-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'hive-card.cjs');
  fs.writeFileSync(file, loadTs('src/main/hiveCard.ts').HIVE_CARD_CJS);
  return spawnSync(process.execPath, [file, ...args], { env: { ...process.env, HIVE_ROOT: root }, encoding: 'utf8' });
}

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

test('a call that reads tasks-archive.jsonl counts as orienting', () => {
  const { isOrientingCall } = loadTs('src/main/orientCalls.ts');
  assert.equal(isOrientingCall({ name: 'Bash', input: { command: 'grep old-card hive/tasks-archive.jsonl' } }), true);
});

test('the written protocol points agents at hive-card for one card, adds no archive text and no jq recipe on tasks.json (send-back 3)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-proto-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  hive.ensureHive();
  const root = hive.root();
  const text = fs.readdirSync(root).filter((f) => f.endsWith('.md')).map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  assert.doesNotMatch(text, /select\(\.id==/);
  assert.doesNotMatch(text, /tasks-archive\.jsonl/);
  assert.match(text, /hive-card/);
});

test('the Boss prompt line for reading one card names hive-card, not jq on tasks.json', () => {
  const src = hiveSource();
  assert.doesNotMatch(src, /jq '\.tasks\[\] \| select\(\.id==/);
});

// ── readers in the design table (send-back 2) ───────────────────────────────

test('fsync: migration fsyncs the backup, the archive, tasks.json and the hive directory', async (t) => {
  const { mgr, root } = makeHive(t, BASE());
  const calls = [];
  const r = await mgr.migrateDoneArchive({ onFsync: (p) => calls.push(path.resolve(p)) });
  assert.equal(r.ok, true);
  for (const want of [r.backup, archFile(root), path.join(root, 'tasks.json'), root]) {
    assert.ok(calls.includes(path.resolve(want)), 'fsynced ' + want + ' (got ' + calls.join(', ') + ')');
  }
  assert.ok(calls.indexOf(path.resolve(r.backup)) < calls.lastIndexOf(path.resolve(archFile(root))), 'the backup is durable before the archive is');
});

test('crash 10 (rework path): a rework send-back on an archived card acts as on the live done card, restored once', async (t) => {
  // A send-back on a done card is refused today ('card is done', test/design-review-real-hive.test.cjs); reopening is a
  // patch to todo (crash 10 above). The archived card must get the same answer as its live twin, restored live once.
  const msg = (id) => ({ id: 'rw-' + id, from: 'harness', to: 'w1', act: 'request', subject: 'Rework ' + id, body: '1. fix it', rework: id, escalate: false, timestamp: new Date().toISOString() });
  const { mgr, root } = await swept(t, [done('old-w', { assignee: 'w1' })]);
  assert.ok(!liveIds(root).includes('old-w'), 'precondition: archived');
  const twin = makeHive(t, [done('live-w', { assignee: 'w1' })]);
  const want = twin.mgr.applyRework('harness', msg('live-w'));
  const out = mgr.applyRework('harness', msg('old-w'));
  assert.deepEqual({ ok: out.ok, reason: out.reason }, { ok: want.ok, reason: want.reason });
  const copies = seen(root).filter((c) => c.id === 'old-w');
  assert.equal(copies.length, 1);
  assert.equal(copies[0].status, 'done');
  assert.equal(liveTasks(root).filter((c) => c.id === 'old-w').length, 1, 'restored live once');
  const hc = runHiveCard(t, root, ['old-w']);
  assert.match(hc.stdout, /# old-w \[done\]/);
});

test('finishedCards (todoNudge): a card closed 1 h ago stays live after a sweep, so the close check sees it', async (t) => {
  const hourAgo = new Date(Date.now() - HOUR).toISOString();
  const { mgr } = await swept(t, [done('mine', { assignee: 'w1', doneAt: hourAgo, updatedAt: hourAgo })]);
  const ledger = mgr.tasks().tasks; // index.ts finishedCards filter
  const finished = ledger.filter((c) => c.assignee === 'w1' && (c.status === 'blocked' || c.status === 'done'));
  assert.deepEqual(finished.map((c) => c.id), ['mine']);
});

test('fleetInputs: open cards and recent done work are equal before and after a sweep', async (t) => {
  const { FleetInputs } = loadTs('src/main/fleetInputs.ts');
  const { mgr, root } = makeHive(t, BASE());
  const fleet = new FleetInputs({ root: () => root, readRegistry: () => ({}), readTasks: () => JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')), countInbox: () => 0, inboxDir: () => root });
  const view = () => fleet.tasks().tasks.filter((c) => c.status !== 'done' || Date.parse(c.doneAt) > Date.now() - 7 * 24 * HOUR).map((c) => c.id).sort();
  const before = view();
  const r = await mgr.sweepDoneArchive();
  assert.ok(r.moved > 0, 'precondition: the sweep moved cards');
  assert.deepEqual(view(), before);
});

test('contextPack essentials stay as they were: hive-card finds archived cards by itself, so no prompt text is added (Boss, send-back 3)', () => {
  const { CORE_PROTOCOL_ESSENTIALS } = loadTs('src/main/contextPack.ts');
  assert.doesNotMatch(CORE_PROTOCOL_ESSENTIALS, /tasks-archive\.jsonl/);
});

test('AskMeTab answer on an archived id (stale view) restores the card with the answer', async (t) => {
  const { mgr, root } = await swept(t);
  const asked = done('asked', { assignee: 'w1', humanQA: [{ q: 'Which one?', askedAt: OLD }] });
  fs.appendFileSync(archFile(root), JSON.stringify({ ...asked, archivedAt: OLD }) + '\n');
  const relay = loadTs('src/main/askRelay.ts');
  const w = relay.writeAskAnswer(root, { cardId: 'asked', answer: 'the first' }, 'lime');
  assert.equal(w.ok, true, String(w.error));
  const rejected = [];
  const n = relay.applyAskAnswers(root, { tasks: () => mgr.tasks(), patchTask: (id, p) => mgr.patchTask(id, p), routeAnswer: () => {}, reject: (r, why) => rejected.push(why) });
  assert.deepEqual(rejected, []);
  assert.equal(n, 1);
  const live = liveTasks(root).filter((c) => c.id === 'asked');
  assert.equal(live.length, 1);
  assert.equal(live[0].humanQA[0].a, 'the first');
});

test('Slack done poll: archiving or restoring a done Slack card posts nothing', async (t) => {
  const slackDone = done('slack-1', { slack: { channel: 'C1', thread_ts: '1.2' } });
  const { mgr, root } = makeHive(t, [...BASE(), slackDone]);
  const pick = reader().newlyDoneSlackCards;
  const baseline = new Set(); // Camp started after the card was archived
  await mgr.sweepDoneArchive();
  assert.deepEqual(pick(liveTasks(root), baseline, new Set()).map((c) => c.id), [], 'archived: nothing to post');
  assert.equal(mgr.patchTask('slack-1', { notes: 'touched' }), true);
  assert.ok(liveIds(root).includes('slack-1'), 'precondition: restored');
  assert.deepEqual(pick(liveTasks(root), baseline, new Set()).map((c) => c.id), [], 'restored but still done: not a new done');
  const fresh = { ...open('slack-2', { slack: { channel: 'C1', thread_ts: '3.4' } }), status: 'done', doneAt: new Date().toISOString() };
  assert.deepEqual(pick([fresh], baseline, new Set()).map((c) => c.id), ['slack-2'], 'a real close still posts');
  const src = indexSource();
  assert.match(src, /newlyDoneSlackCards\(/, 'pollSlackDoneTasks picks through the shared helper');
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

test('scratch reclaim: the verdict for a worktree is the same with its done card live and archived', async (t) => {
  const { openCardsReferencing } = loadTs('src/main/worktreeCloseout.ts');
  const wt = path.join(os.tmpdir(), 'md-reclaim-wt-5368');
  const { mgr } = makeHive(t, [...BASE(), done('wt-done', { worktree: wt }), open('wt-open', { worktree: wt + '-other' })]);
  const verdict = () => [wt, wt + '-other'].map((d) => openCardsReferencing(mgr.tasks().tasks, d));
  const before = verdict();
  await mgr.sweepDoneArchive();
  assert.deepEqual(verdict(), before);
});
