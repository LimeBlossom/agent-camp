'use strict';
// Card 478: a Unity broker stall poll must not re-read the whole unity.log or re-walk Library on every tick.
const test = require('node:test');
const assert = require('node:assert');
const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const b = require('../test-support/load-ts.cjs')('src/main/unityBroker.ts');

const BIG_LOG_BYTES = 2_000_000;
const LIBRARY_DIRS = 60;
const LIBRARY_FILES_PER_DIR = 100;
const POLLS = 20;
const MAX_BYTES_PER_UNCHANGED_POLL = 1000;

/** A fake disk that counts the bytes read (whole-file and ranged) and the lstat and readdir calls made. */
function countingFs(counts) {
  return {
    ...nodeFs,
    readFileSync: (...a) => { const s = nodeFs.readFileSync(...a); counts.bytes += Buffer.byteLength(s); return s; },
    readSync: (fd, buf, o, l, p) => { const n = nodeFs.readSync(fd, buf, o, l, p); counts.bytes += n; return n; },
    lstatSync: (...a) => { counts.lstat++; return nodeFs.lstatSync(...a); },
    readdirSync: (...a) => { counts.readdir++; return nodeFs.readdirSync(...a); },
  };
}

test('projectLoadFinished reads only appended bytes and stays true', () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'tick478-'));
  const log = path.join(dir, 'unity.log');
  nodeFs.writeFileSync(log, 'x'.repeat(BIG_LOG_BYTES));
  const counts = { bytes: 0, lstat: 0, readdir: 0 };
  b.setBrokerOs({ fs: countingFs(counts) });
  try {
    assert.strictEqual(b.projectLoadFinished(log), false);
    counts.bytes = 0;
    for (let i = 0; i < 5; i++) assert.strictEqual(b.projectLoadFinished(log), false);
    assert.ok(counts.bytes < MAX_BYTES_PER_UNCHANGED_POLL, `re-read ${counts.bytes} bytes of an unchanged ${BIG_LOG_BYTES}-byte log`);
    nodeFs.appendFileSync(log, '\n[Project] Loading completed in 3s\n');
    assert.strictEqual(b.projectLoadFinished(log), true);
    counts.bytes = 0;
    assert.strictEqual(b.projectLoadFinished(log), true);
    assert.ok(counts.bytes < MAX_BYTES_PER_UNCHANGED_POLL);
  } finally { b.setBrokerOs(); nodeFs.rmSync(dir, { recursive: true, force: true }); }
});

test('projectLoadFinished reads at most the cap per call and resumes', () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'tick478-'));
  const log = path.join(dir, 'unity.log');
  const cap = b.LOAD_SCAN_MAX_READ_BYTES;
  nodeFs.writeFileSync(log, 'x'.repeat(cap * 2 + 100) + '\n[Project] Loading completed in 3s\n');
  const counts = { bytes: 0, lstat: 0, readdir: 0 };
  b.setBrokerOs({ fs: countingFs(counts) });
  try {
    let calls = 0;
    while (!b.projectLoadFinished(log)) {
      assert.ok(counts.bytes <= cap + 1000, `one call read ${counts.bytes} bytes`);
      counts.bytes = 0;
      assert.ok(++calls < 10);
    }
    assert.ok(calls >= 2);
  } finally { b.setBrokerOs(); nodeFs.rmSync(dir, { recursive: true, force: true }); }
});

const MIN = 60_000;
const SEC = 1000;
const STALL_MIN = 10;
const HUNG_MIN = 2;

/** A run folder and project whose unity.log and Library mtimes the test sets, with a count of Library walks. */
function quietFixture(t, { shutdown = false } = {}) {
  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'tick478-'));
  const results = path.join(root, 'results');
  const project = path.join(root, 'project');
  const library = path.join(project, 'Library');
  const file = path.join(library, 'f');
  const log = path.join(results, 'unity.log');
  nodeFs.mkdirSync(results);
  nodeFs.mkdirSync(library, { recursive: true });
  nodeFs.writeFileSync(file, '1');
  nodeFs.writeFileSync(log, shutdown ? 'work done\nCleanup mono\n' : 'working\n');
  const fx = { results, project, library, walks: 0 };
  fx.touchLibrary = (ms) => { nodeFs.utimesSync(file, ms / SEC, ms / SEC); nodeFs.utimesSync(library, ms / SEC, ms / SEC); };
  fx.touchLog = (ms) => nodeFs.utimesSync(log, ms / SEC, ms / SEC);
  b.setBrokerOs({ fs: { ...nodeFs, readdirSync: (...a) => { if (a[0] === library) fx.walks++; return nodeFs.readdirSync(...a); } } });
  t.after(() => { b.setBrokerOs(); nodeFs.rmSync(root, { recursive: true, force: true }); });
  return fx;
}

test('a run quiet under both windows is never walked', (t) => {
  const fx = quietFixture(t);
  const start = 100 * MIN;
  fx.touchLog(start); fx.touchLibrary(start);
  for (let ms = start; ms < start + STALL_MIN * MIN; ms += 30 * SEC) {
    assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, ms, HUNG_MIN, STALL_MIN), null);
  }
  assert.strictEqual(fx.walks, 0);
  assert.strictEqual(b.lastLibraryWalk(fx.library), undefined, 'no walk is recorded when none ran');
});

test('a Library write since the last walk is seen before a stall is declared (send-back 2)', (t) => {
  const fx = quietFixture(t);
  const start = 100 * MIN;
  fx.touchLog(start); fx.touchLibrary(start);
  const walkAt = start + STALL_MIN * MIN + SEC;
  assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, walkAt, HUNG_MIN, STALL_MIN), 'stall');
  assert.deepStrictEqual(b.lastLibraryWalk(fx.library), { at: walkAt, newest: start }, 'the cache holds the real walk: its time and the newest mtime it found');
  fx.touchLibrary(walkAt + 5 * SEC);
  fx.walks = 0;
  const check = walkAt + 30 * SEC;
  assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, check, HUNG_MIN, STALL_MIN), null, 'stopped as stalled 25 s after Library changed');
  assert.strictEqual(fx.walks, 1, 'the cached value crossed the window, so the decision walked once');
  assert.deepStrictEqual(b.lastLibraryWalk(fx.library), { at: check, newest: walkAt + 5 * SEC });
  // The fresh value is now cached: the following ticks are under the window and do not walk.
  fx.walks = 0;
  for (let i = 1; i <= 10; i++) assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, check + i * 30 * SEC, HUNG_MIN, STALL_MIN), null);
  assert.strictEqual(fx.walks, 0);
});

test('a run quiet after its shutdown line is hung 30 s after a walk (send-back 4)', (t) => {
  const fx = quietFixture(t, { shutdown: true });
  const start = 100 * MIN;
  fx.touchLog(start); fx.touchLibrary(start);
  assert.strictEqual(b.lastRunProgressMs(fx.results, fx.project, start, start + HUNG_MIN * MIN - 10 * SEC), start);
  assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, start + HUNG_MIN * MIN - 10 * SEC, HUNG_MIN, STALL_MIN), null);
  assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, start + HUNG_MIN * MIN + 20 * SEC, HUNG_MIN, STALL_MIN), 'hung', 'a walk 30 s earlier hid the quiet run');
});

test('a quiet log with no shutdown line walks only when the stall window is crossed', (t) => {
  const fx = quietFixture(t);
  const start = 100 * MIN;
  fx.touchLog(start); fx.touchLibrary(start);
  for (let ms = start + HUNG_MIN * MIN + SEC; ms < start + STALL_MIN * MIN; ms += 30 * SEC) {
    assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, ms, HUNG_MIN, STALL_MIN), null);
  }
  assert.strictEqual(fx.walks, 0, 'past the hung window without a shutdown line there is no decision to make');
  assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, start + STALL_MIN * MIN + SEC, HUNG_MIN, STALL_MIN), 'stall');
  assert.strictEqual(fx.walks, 1);
});

test('a long import that keeps writing Library is walked once per window, not per tick', (t) => {
  const fx = quietFixture(t);
  const start = 100 * MIN;
  const ticks = 6 * STALL_MIN * 2;
  fx.touchLog(start);
  for (let i = 1; i <= ticks; i++) {
    const ms = start + i * 30 * SEC;
    fx.touchLibrary(ms - SEC);
    assert.strictEqual(b.runQuietVerdict(fx.results, fx.project, start, ms, HUNG_MIN, STALL_MIN), null);
  }
  assert.ok(fx.walks >= 1 && fx.walks <= 6, `${fx.walks} walks in ${ticks} ticks`);
});

test('a stall poll over a big unity.log and a Library past the walk cap does a bounded amount of disk work', () => {
  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'tick478-'));
  const project = path.join(root, 'project');
  const results = path.join(root, 'results');
  nodeFs.mkdirSync(results);
  for (let i = 0; i < LIBRARY_DIRS; i++) {
    const d = path.join(project, 'Library', `d${i}`);
    nodeFs.mkdirSync(d, { recursive: true });
    for (let j = 0; j < LIBRARY_FILES_PER_DIR; j++) nodeFs.writeFileSync(path.join(d, `f${j}`), '1');
  }
  const log = path.join(results, 'unity.log');
  nodeFs.writeFileSync(log, 'x'.repeat(BIG_LOG_BYTES));
  const counts = { bytes: 0, lstat: 0, readdir: 0 };
  const t0 = Date.now();
  b.setBrokerOs({ fs: countingFs(counts) });
  try {
    // One poll as the stall watch runs it for a -runTests run still loading its project.
    const poll = (i) => {
      const { minutes, loading } = b.effectiveStallMinutes(undefined, true, log);
      // Hung window off: past it each poll reads the log tail for the shutdown line, as before this card.
      const verdict = b.runQuietVerdict(results, project, t0, t0 + i * 30 * SEC, 0, minutes);
      return { verdict, minutes, loading };
    };
    const first = poll(0);
    assert.strictEqual(first.loading, true);
    for (let i = 1; i <= POLLS; i++) {
      counts.bytes = 0; counts.lstat = 0; counts.readdir = 0;
      const p = poll(i);
      const quietMin = i * 30 * SEC / MIN;
      if (quietMin > p.minutes) break; // the decision itself walks, once
      assert.strictEqual(p.verdict, null);
      assert.ok(counts.bytes < MAX_BYTES_PER_UNCHANGED_POLL, `poll ${i} read ${counts.bytes} bytes of the unchanged log`);
      assert.strictEqual(counts.lstat, 0, `poll ${i} walked Library (${counts.lstat} lstat calls)`);
      assert.strictEqual(counts.readdir, 0, `poll ${i} listed Library (${counts.readdir} readdir calls)`);
    }
  } finally { b.setBrokerOs(); nodeFs.rmSync(root, { recursive: true, force: true }); }
});

test('a log replaced in place by a new run (same first bytes, larger, no marker) is not loaded', () => {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'tick478-'));
  const log = path.join(dir, 'unity.log');
  try {
    const head = 'Unity Editor header line shared by every run\n';
    nodeFs.writeFileSync(log, head + '[Project] Loading completed in 3s\n');
    const run1 = b.runScanKey('a/r1', 1000), run2 = b.runScanKey('a/r2', 2000);
    assert.strictEqual(b.projectLoadFinished(log, run1), true);
    nodeFs.writeFileSync(log, head + 'Unloading 22 Unused Serialized files\n'.repeat(20));
    assert.strictEqual(b.projectLoadFinished(log, run2), false);
    b.dropLoadScan(log);
    nodeFs.writeFileSync(log, head + '[Project] Loading completed in 3s\n');
    assert.strictEqual(b.projectLoadFinished(log, run2), true);
    b.dropLoadScan(log);
    nodeFs.writeFileSync(log, head + 'Unloading\n'.repeat(50));
    assert.strictEqual(b.projectLoadFinished(log, run2), false, 'a dropped scan starts afresh');
  } finally { b.dropLoadScan(log); nodeFs.rmSync(dir, { recursive: true, force: true }); }
});
