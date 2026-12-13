'use strict';

// Card 2281: the stall probe could not name 89% of main-thread blocking (rows only cover
// wrapped runs over 100 ms), and the agent jail cannot see Camp's PIDs to attach a profiler.
// Camp now samples its own main thread when a heartbeat gap shows it stalling, writes the
// .cpuprofile under userData, and logs a 'main-profile' row naming the hot functions.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const inspector = require('node:inspector');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const load = () => loadTs('src/main/mainProfiler.ts');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-main-profile-'));
  t.after(() => rmTree(dir));
  return dir;
}

// 8 samples, 1 ms apart: idle x2, outer x1, inner (called by outer) x2, outer again under inner
// (recursion) x1, GC x1, program x1.
const URL = '/tmp/.mount_x/resources/app.asar/out/main/index.js';
function fixtureProfile() {
  const frame = (functionName, url = '', lineNumber = -1) => ({ functionName, scriptId: '0', url, lineNumber, columnNumber: 0 });
  return {
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2, 3, 4, 5] },
      { id: 2, callFrame: frame('(idle)') },
      { id: 3, callFrame: frame('(garbage collector)') },
      { id: 4, callFrame: frame('outer', URL, 9), children: [6] },
      { id: 5, callFrame: frame('(program)') },
      { id: 6, callFrame: frame('inner', URL, 19), children: [7] },
      { id: 7, callFrame: frame('outer', URL, 9) }
    ],
    startTime: 0,
    endTime: 8000,
    samples: [2, 2, 4, 6, 6, 7, 3, 5],
    timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]
  };
}

test('summarizeProfile: self and inclusive ms per function, idle left out of busy, GC named', () => {
  const { summarizeProfile } = load();
  const s = summarizeProfile(fixtureProfile());
  assert.equal(s.sampledMs, 8);
  assert.equal(s.busyMs, 6);
  assert.equal(s.busyPct, 75);
  assert.equal(s.gcMs, 1);
  // Self time: where the samples landed. Ties sort by name.
  assert.deepEqual(s.self, [
    { fn: 'inner', at: 'index.js:20', ms: 2, pct: 25 },
    { fn: 'outer', at: 'index.js:10', ms: 2, pct: 25 },
    { fn: '(garbage collector)', at: '', ms: 1, pct: 12.5 },
    { fn: '(program)', at: '', ms: 1, pct: 12.5 }
  ]);
  // Inclusive: every function on the sampled stack, counted once per sample even when recursive.
  assert.deepEqual(s.inclusive.slice(0, 2), [
    { fn: 'outer', at: 'index.js:10', ms: 4, pct: 50 },
    { fn: 'inner', at: 'index.js:20', ms: 3, pct: 37.5 }
  ]);
  assert.ok(!s.self.some((e) => e.fn === '(idle)' || e.fn === '(root)'), 'idle and root are not hot paths');
  assert.ok(!s.inclusive.some((e) => e.fn === '(idle)' || e.fn === '(root)'), 'idle and root are not hot paths');
});

function fakeProfiler(t, over = {}) {
  const { MainProfiler } = load();
  const dir = tempDir(t);
  const posts = [];
  const rows = [];
  const scheduled = [];
  const clock = { now: Date.UTC(2026, 11, 8, 12, 0, 0) };
  const profiler = new MainProfiler({
    openSession: () => ({
      post: (method, params, cb) => {
        posts.push(method);
        const done = typeof params === 'function' ? params : cb;
        if (done) done(null, method === 'Profiler.stop' ? { profile: fixtureProfile() } : {});
      },
      disconnect: () => posts.push('disconnect')
    }),
    now: () => clock.now,
    dir: () => dir,
    log: (r) => rows.push(r),
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); },
    ...over
  });
  return { profiler, dir, posts, rows, scheduled, clock };
}

test('a heartbeat gap at the trigger starts one capture; a shorter gap or a second gap does not', async (t) => {
  const { PROFILE_TRIGGER_GAP_MS, PROFILE_DURATION_MS } = load();
  const { profiler, posts, scheduled } = fakeProfiler(t);
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS - 1), false);
  assert.deepEqual(posts, []);
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), true);
  assert.ok(posts.includes('Profiler.enable') && posts.includes('Profiler.start'), posts.join(','));
  assert.ok(posts.indexOf('Profiler.setSamplingInterval') < posts.indexOf('Profiler.start'), 'interval is set before start');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, PROFILE_DURATION_MS);
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS * 5), false, 'no second capture while one runs');
  assert.equal(posts.filter((m) => m === 'Profiler.start').length, 1);
});

test('the capture ends in a .cpuprofile file and a main-profile log row naming the hot functions', async (t) => {
  const { PROFILE_TRIGGER_GAP_MS } = load();
  const { profiler, dir, posts, rows, scheduled } = fakeProfiler(t);
  profiler.onGap(PROFILE_TRIGGER_GAP_MS + 300);
  await scheduled[0].fn();
  assert.ok(posts.includes('Profiler.stop'));
  assert.ok(posts.includes('disconnect'), 'the session is closed after the capture');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.kind, 'main-profile');
  assert.equal(row.reason, `after heartbeat gap ${PROFILE_TRIGGER_GAP_MS + 300} ms`, 'the row says the capture follows the gap, not that it covers it');
  assert.equal(path.dirname(row.file), dir);
  assert.match(path.basename(row.file), /^main-.*\.cpuprofile$/);
  assert.ok(Array.isArray(JSON.parse(fs.readFileSync(row.file, 'utf8')).nodes), 'the file is the raw V8 profile');
  assert.equal(row.busyPct, 75);
  assert.equal(row.gcMs, 1);
  assert.equal(row.inclusive[0].fn, 'outer');
  assert.equal(profiler.capturing(), false);
});

test('captures are at most one per cooldown, counted from the start of the last one', async (t) => {
  const { PROFILE_TRIGGER_GAP_MS, PROFILE_COOLDOWN_MS } = load();
  const { profiler, scheduled, clock } = fakeProfiler(t);
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), true);
  await scheduled[0].fn();
  clock.now += PROFILE_COOLDOWN_MS - 1;
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), false);
  clock.now += 1;
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), true);
});

test('only the newest PROFILE_KEEP profiles stay on disk; other files are left alone', async (t) => {
  const { PROFILE_TRIGGER_GAP_MS, PROFILE_KEEP } = load();
  const { profiler, dir, scheduled } = fakeProfiler(t);
  for (let i = 0; i < PROFILE_KEEP; i++) fs.writeFileSync(path.join(dir, `main-0000-${i}.cpuprofile`), '{}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');
  profiler.onGap(PROFILE_TRIGGER_GAP_MS);
  await scheduled[0].fn();
  const kept = fs.readdirSync(dir).filter((f) => /^main-.*\.cpuprofile$/.test(f)).sort();
  assert.equal(kept.length, PROFILE_KEEP);
  assert.ok(!kept.includes('main-0000-0.cpuprofile'), 'the oldest profile is pruned');
  assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
});

test('a profiler that cannot start never throws into the caller and does not burn the cooldown', (t) => {
  const { PROFILE_TRIGGER_GAP_MS } = load();
  let failOpen = true;
  const { profiler, posts } = fakeProfiler(t, {
    openSession: () => {
      if (failOpen) throw new Error('inspector unavailable');
      return {
        post: (method, params, cb) => {
          posts.push(method);
          const done = typeof params === 'function' ? params : cb;
          if (done) done(null, method === 'Profiler.stop' ? { profile: fixtureProfile() } : {});
        },
        disconnect: () => posts.push('disconnect')
      };
    }
  });
  assert.doesNotThrow(() => assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), false));
  assert.equal(profiler.capturing(), false);
  failOpen = false;
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), true, 'a failed openSession must not burn the 1h cooldown');
  assert.equal(profiler.capturing(), true);
});

test('an async error in Profiler.enable/start closes the session, spares the cooldown, and makes finish a no-op', async (t) => {
  const { PROFILE_TRIGGER_GAP_MS } = load();
  let failStart = true;
  const { profiler, posts, rows, scheduled } = fakeProfiler(t, {
    openSession: () => ({
      post: (method, params, cb) => {
        posts.push(method);
        const done = typeof params === 'function' ? params : cb;
        if (!done) return;
        queueMicrotask(() => {
          if (failStart && method === 'Profiler.start') done(new Error('start failed'));
          else done(null, method === 'Profiler.stop' ? { profile: fixtureProfile() } : {});
        });
      },
      disconnect: () => posts.push('disconnect')
    })
  });
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), true);
  // Let the async Profiler.enable -> setSamplingInterval -> start error chain settle.
  await new Promise((r) => setImmediate(r));
  assert.equal(profiler.capturing(), false, 'async start error disconnects and clears capturing');
  assert.ok(posts.includes('disconnect'));
  // The scheduled finish for the aborted session must be a no-op.
  await scheduled[0].fn();
  assert.equal(posts.filter((m) => m === 'Profiler.stop').length, 0);
  assert.equal(rows.length, 0);
  // Cooldown was restored so a subsequent gap starts a fresh capture immediately.
  failStart = false;
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), true, 'async start failure must not burn the cooldown');
  await new Promise((r) => setImmediate(r));
  await scheduled[1].fn();
  assert.equal(rows.length, 1);
});

test('finish writes a large multi-chunk profile cleanly and yields across chunks', async (t) => {
  const { PROFILE_TRIGGER_GAP_MS } = load();
  const nodes = Array.from({ length: 1200 }, (_, i) => ({
    id: i + 1,
    callFrame: { functionName: i === 0 ? '(root)' : `fn${i}`, scriptId: '1', url: URL, lineNumber: i, columnNumber: 0 },
    children: i < 1199 ? [i + 2] : undefined
  }));
  const samples = Array.from({ length: 25_000 }, (_, i) => (i % 1199) + 2);
  const timeDeltas = Array.from({ length: 25_000 }, () => 1000);
  const big = { nodes, startTime: 0, endTime: 25_000_000, samples, timeDeltas };
  const { profiler, rows, scheduled } = fakeProfiler(t, {
    openSession: () => ({
      post: (method, params, cb) => {
        const done = typeof params === 'function' ? params : cb;
        if (done) done(null, method === 'Profiler.stop' ? { profile: big } : {});
      },
      disconnect: () => {}
    })
  });
  profiler.onGap(PROFILE_TRIGGER_GAP_MS);
  let yielded = 0;
  const finishPromise = scheduled[0].fn();
  const tick = setImmediate(() => { yielded++; });
  await finishPromise;
  clearImmediate(tick);
  assert.ok(yielded >= 1, 'writing/summarizing a large profile should yield to the event loop');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sampledMs, 25_000);
  const parsed = JSON.parse(fs.readFileSync(rows[0].file, 'utf8'));
  assert.equal(parsed.nodes.length, 1200);
  assert.equal(parsed.samples.length, 25_000);
  assert.equal(parsed.timeDeltas.length, 25_000);
});

function burnCpuForProfilerTest(ms) {
  const end = performance.now() + ms;
  let x = 0;
  while (performance.now() < end) x += Math.sqrt(x + 1);
  return x;
}

test('the real node:inspector capture names the function that burned the CPU', async (t) => {
  const { MainProfiler, PROFILE_TRIGGER_GAP_MS } = load();
  const dir = tempDir(t);
  let logged;
  const row = new Promise((resolve) => { logged = resolve; });
  const profiler = new MainProfiler({
    openSession: () => { const s = new inspector.Session(); s.connect(); return s; },
    now: () => Date.now(),
    dir: () => dir,
    log: (r) => logged(r),
    schedule: (fn, ms) => { setTimeout(fn, ms); },
    durationMs: 400
  });
  assert.equal(profiler.onGap(PROFILE_TRIGGER_GAP_MS), true);
  burnCpuForProfilerTest(300);
  const r = await row;
  const hit = r.inclusive.find((e) => e.fn === 'burnCpuForProfilerTest');
  assert.ok(hit, JSON.stringify(r.inclusive));
  assert.ok(hit.ms >= 100, `burned 300 ms, profile saw ${hit.ms} ms`);
  assert.ok(fs.existsSync(r.file));
});

test('the stall probe hands every heartbeat gap over the report threshold to a gap listener', () => {
  const { StallProbe, STALL_REPORT_MS } = loadTs('src/main/stallProbe.ts');
  let now = 0;
  const probe = new StallProbe(() => {}, () => now);
  const gaps = [];
  probe.onGap((ms) => gaps.push(ms));
  probe.heartbeatGap(0, STALL_REPORT_MS - 1);
  probe.heartbeatGap(100, 2500);
  // A gap a wrapped run fully explains gets no second log row, but it still reaches the listener.
  probe.timed('timer:slow', () => { now += 800; });
  probe.heartbeatGap(0, 800);
  assert.deepEqual(gaps, [2500, 800]);
});

test('installMainProfiler wires StallProbe gaps end-to-end into MainProfiler and respects dispose', async (t) => {
  const { installMainProfiler, PROFILE_TRIGGER_GAP_MS } = load();
  const { StallProbe } = loadTs('src/main/stallProbe.ts');
  const dir = tempDir(t);
  const rows = [];
  const scheduled = [];
  const probe = new StallProbe(() => {}, () => 0);
  const { profiler, dispose } = installMainProfiler(probe, {
    openSession: () => ({
      post: (method, params, cb) => {
        const done = typeof params === 'function' ? params : cb;
        if (done) done(null, method === 'Profiler.stop' ? { profile: fixtureProfile() } : {});
      },
      disconnect: () => {}
    }),
    now: () => Date.UTC(2026, 11, 8, 12, 0, 0),
    dir: () => dir,
    log: (r) => rows.push(r),
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); }
  });
  probe.heartbeatGap(0, PROFILE_TRIGGER_GAP_MS + 250);
  assert.equal(profiler.capturing(), true);
  assert.equal(scheduled.length, 1);
  await scheduled[0].fn();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'main-profile');
  assert.ok(fs.existsSync(rows[0].file));
  dispose();
  probe.heartbeatGap(0, PROFILE_TRIGGER_GAP_MS + 500);
  assert.equal(profiler.capturing(), false, 'disposed wiring no longer reacts to stall gaps');
});

test('installing twice on one probe (a second hive bootstrap) leaves one listener: one gap, one session', (t) => {
  const { installMainProfiler, PROFILE_TRIGGER_GAP_MS } = load();
  const { StallProbe } = loadTs('src/main/stallProbe.ts');
  const dir = tempDir(t);
  let sessions = 0;
  const scheduled = [];
  const deps = {
    openSession: () => {
      sessions++;
      return { post: (method, params, cb) => { const done = typeof params === 'function' ? params : cb; if (done) done(null, {}); }, disconnect: () => {} };
    },
    now: () => Date.UTC(2026, 11, 8, 12, 0, 0),
    dir: () => dir,
    log: () => {},
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); }
  };
  const probe = new StallProbe(() => {}, () => 0);
  const first = installMainProfiler(probe, deps);
  const second = installMainProfiler(probe, deps);
  assert.equal(second.profiler, first.profiler);
  probe.heartbeatGap(0, PROFILE_TRIGGER_GAP_MS + 250);
  assert.equal(sessions, 1);
  assert.equal(scheduled.length, 1);
  second.dispose();
  const third = installMainProfiler(probe, deps);
  assert.notEqual(third.profiler, first.profiler, 'after dispose a fresh install wires again');
});

test('Camp installs the main profiler on stallProbe under userData/main-profiles', () => {
  const src = indexSource();
  assert.match(src, /installMainProfiler\(\s*stallProbe\s*,/);
  assert.match(src, /'main-profiles'/);
});
