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
const { until } = require('../test-support/wait.cjs');
const { archive, OLD } = require('../test-support/done-archive-sweep-5368-fixture.cjs');

const TAGS = ['a', 'b', 'c', 'd'];

test('concurrent takeover of a stale lock never loses a line', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-archive-take-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks-archive.jsonl');
  const lock = path.join(dir, archive().ARCHIVE_LOCK);
  // A pid no kernel hands out (above Linux's pid_max ceiling of 2^22), so it cannot be reused by a live process.
  const deadPid = 2 ** 31 - 1;
  assert.throws(() => process.kill(deadPid, 0), { code: 'ESRCH' }, 'seeded stale pid must not name any process');
  const script = (tag) => `const load = require('./test-support/load-ts.cjs'); const { appendArchiveLines } = load('src/main/doneArchive.ts');
require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'ready-'))} + '${tag}', '');
while (!require('fs').existsSync(${JSON.stringify(path.join(dir, 'go'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
for (let i = 0; i < 40; i++) appendArchiveLines(${JSON.stringify(file)}, [{ id: '${tag}-' + i, status: 'done' }], '${OLD}', { lockWaitMs: Infinity });`;
  for (let round = 0; round < 3; round++) {
    fs.rmSync(file, { force: true });
    fs.rmSync(path.join(dir, 'go'), { force: true });
    for (const tag of TAGS) fs.rmSync(path.join(dir, 'ready-' + tag), { force: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }));
    const kids = TAGS.map((tag) => new Promise((res) => {
      const c = spawn(process.execPath, ['-e', script(tag)], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
      t.after(() => c.kill());
      c.on('exit', res);
    }));
    // Release only once every child has loaded the module and is parked at the gate: state, not a sleep.
    // The hang timer and an early child exit both bound this wait, so a child that dies before ready fails the test.
    let hung;
    const bound = new Promise((_, rej) => { hung = setTimeout(() => rej(new Error('children hung')), 90_000); });
    let stop = false;
    const ready = (async () => {
      await until(() => stop || TAGS.every((tag) => fs.existsSync(path.join(dir, 'ready-' + tag))));
    })();
    const early = Promise.race(kids.map((k, i) => k.then((code) => {
      if (!fs.existsSync(path.join(dir, 'ready-' + TAGS[i]))) throw new Error('child ' + TAGS[i] + ' exited (' + code + ') before ready');
      return new Promise(() => {});
    })));
    await Promise.race([ready, early, bound]).catch((e) => { clearTimeout(hung); throw e; }).finally(() => { stop = true; });
    fs.writeFileSync(path.join(dir, 'go'), '');
    const codes = await Promise.race([Promise.all(kids), bound])
      .finally(() => clearTimeout(hung));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    const ids = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
    assert.equal(new Set(ids).size, 160, 'round ' + round + ': every line landed once');
  }
});
