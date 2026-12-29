'use strict';

// Part 3 of 3 of done-archive-sweep-5368.test.cjs; the contract and shared fixture are in the first part and test-support/done-archive-sweep-5368-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');
const { HiveManager, archive, plan, reader, LOAD_TS, OLD, done, open, makeHive, liveTasks, archFile, archLines, seen, BASE, runHiveCard } = require('../test-support/done-archive-sweep-5368-fixture.cjs');

const HOUR = 3_600_000;

const liveIds = (root) => liveTasks(root).map((c) => c.id).sort();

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

test('crash 6b: the lock path only ever appears by linking a complete file, never by writing to it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-vis-'));
  t.after(() => rmTree(dir));
  const a = archive();
  const file = path.join(dir, 'tasks-archive.jsonl');
  const lock = path.resolve(dir, a.ARCHIVE_LOCK);
  const isLock = (p) => typeof p === 'string' && path.resolve(p) === lock;
  const real = { linkSync: fs.linkSync, writeFileSync: fs.writeFileSync, openSync: fs.openSync, appendFileSync: fs.appendFileSync };
  t.after(() => Object.assign(fs, real));
  let links = 0;
  const bad = [];
  fs.linkSync = (src, dest) => {
    if (isLock(dest)) {
      links++;
      let body;
      try { body = JSON.parse(fs.readFileSync(src, 'utf8')); } catch (e) { bad.push('unparsable source: ' + e.message); }
      if (body && typeof body.pid !== 'number') bad.push('no pid: ' + JSON.stringify(body));
    }
    return real.linkSync(src, dest);
  };
  for (const name of ['writeFileSync', 'openSync', 'appendFileSync']) {
    fs[name] = (p, ...rest) => { if (isLock(p)) bad.push(name + ' on the lock path'); return real[name](p, ...rest); };
  }
  for (let i = 0; i < 20; i++) a.appendArchiveLines(file, [done('x-' + i)], OLD);
  real.writeFileSync(lock, JSON.stringify({ pid: 2147483000, startedAt: 'x' }));
  a.appendArchiveLines(file, [done('after-stale')], OLD);
  assert.deepEqual(bad, []);
  assert.ok(links >= 21, 'every append took the lock by link: ' + links);
  assert.equal(fs.existsSync(lock), false, 'released');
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

test('crash 6d: a stale wait mark of a live process (waiter SIGKILLed, pid reused) is removed and never waited on', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-stalemark-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'tasks-archive.jsonl');
  process.kill(process.ppid, 0); // precondition: the mark's pid is alive and not ours
  const mark = path.join(dir, archive().ARCHIVE_LOCK + '.wait.' + process.ppid);
  fs.writeFileSync(mark, '');
  const old = (Date.now() - 3_600_000) / 1000;
  fs.utimesSync(mark, old, old);
  const realWait = Atomics.wait;
  let waits = 0;
  Atomics.wait = (...args) => { waits++; return realWait(...args); };
  t.after(() => { Atomics.wait = realWait; });
  const { appendArchiveLines } = archive();
  for (let i = 0; i < 3; i++) appendArchiveLines(file, [done('s' + i)], OLD);
  assert.equal(fs.existsSync(mark), false, 'stale mark removed');
  assert.equal(waits, 0, 'no append waited on the lock or yielded to the stale mark');
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 3);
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
  const { coreProtocolEssentials } = loadTs('src/main/contextPack.ts');
  assert.doesNotMatch(coreProtocolEssentials('claude-repl'),/tasks-archive\.jsonl/);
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

test('scratch reclaim: the verdict for a worktree is the same with its done card live and archived', async (t) => {
  const { openCardsReferencing } = loadTs('src/main/worktreeCloseout.ts');
  const wt = path.join(os.tmpdir(), 'md-reclaim-wt-5368');
  const { mgr } = makeHive(t, [...BASE(), done('wt-done', { worktree: wt }), open('wt-open', { worktree: wt + '-other' })]);
  const verdict = () => [wt, wt + '-other'].map((d) => openCardsReferencing(mgr.tasks().tasks, d));
  const before = verdict();
  await mgr.sweepDoneArchive();
  assert.deepEqual(verdict(), before);
});

test('stale-lock takeover: concurrent contenders never hold the lock together', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-race-'));
  const lock = path.join(dir, 'tasks-archive.lock');
  const script = `
    const m = require(${JSON.stringify(LOAD_TS)})('src/main/doneArchive.ts');
    const fs = require('fs');
    const lock = ${JSON.stringify(lock)}, cs = ${JSON.stringify(path.join(dir, 'cs'))};
    let bad = 0;
    for (let i = 0; i < 150; i++) {
      if (!m.tryLock(lock)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); continue; }
      try { fs.mkdirSync(cs); } catch { bad++; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      try { fs.rmdirSync(cs); } catch {}
      m.unlock(lock);
    }
    process.stdout.write(String(bad));`;
  for (let round = 0; round < 5; round++) {
    fs.writeFileSync(lock, JSON.stringify({ pid: 2147483000, startedAt: 'x' }));
    const outs = [0, 1, 2].map(() => spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' }));
    for (const o of outs) assert.equal(o.stdout.trim(), '0', o.stderr);
  }
});

test('stale-lock takeover with a planted stale guard: three parallel contenders never hold together', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-guard-'));
  const lock = path.join(dir, 'tasks-archive.lock');
  const script = `
    const m = require(${JSON.stringify(LOAD_TS)})('src/main/doneArchive.ts');
    const fs = require('fs');
    const lock = ${JSON.stringify(lock)}, cs = ${JSON.stringify(path.join(dir, 'cs'))};
    let bad = 0;
    for (let i = 0; i < 150; i++) {
      if (!m.tryLock(lock)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); continue; }
      try { fs.mkdirSync(cs); } catch { bad++; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      try { fs.rmdirSync(cs); } catch {}
      m.unlock(lock);
    }
    process.stdout.write(String(bad));`;
  const run = () => new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', script]);
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('close', () => resolve(out.trim()));
  });
  for (let round = 0; round < 5; round++) {
    fs.writeFileSync(lock, JSON.stringify({ pid: 2147483000, startedAt: 'x' }));
    fs.writeFileSync(lock + '.reclaim', '');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock + '.reclaim', old, old);
    const outs = await Promise.all([run(), run(), run()]);
    assert.deepEqual(outs, ['0', '0', '0']);
    for (const f of fs.readdirSync(dir)) if (f !== 'tasks-archive.lock') assert.fail('left behind: ' + f);
    fs.rmSync(lock, { force: true });
  }
});

test('a reclaimer with a stale view does not delete a lock or guard that replaced what it read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-ident-'));
  const lock = path.join(dir, 'tasks-archive.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483000, startedAt: 'x' }));
  fs.writeFileSync(lock + '.reclaim', 'live-guard');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock + '.reclaim', old, old);
  // A live guard (even an old-looking one) is only removed when its content is what was read; a fresh holder survives.
  const b = archive();
  const got = [b.tryLock(lock), b.tryLock(lock)];
  assert.ok(got.includes(true), 'stale guard then dead lock are cleared within two calls');
  assert.equal(fs.existsSync(lock + '.reclaim'), false);
  b.unlock(lock);
  fs.rmSync(lock, { force: true });
  const a = archive();
  assert.equal(a.tryLock(lock), true);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, startedAt: 'x' }));
  a.unlock(lock);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.ppid);
});

test('unlock leaves a lock another live process took over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-own-'));
  const lock = path.join(dir, 'tasks-archive.lock');
  const a = archive();
  assert.equal(a.tryLock(lock), true);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, startedAt: 'x' }));
  a.unlock(lock);
  assert.equal(fs.existsSync(lock), true);
});