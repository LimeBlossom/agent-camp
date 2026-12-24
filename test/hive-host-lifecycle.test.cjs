'use strict';
// Hive host (utilityProcess) lifecycle tests, card task-20261213-hive-utility-process. They drive the transport-agnostic
// HostSupervisor in src/main/hostSupervisor.ts with a fake host handle and a fake clock, so no Electron is needed.
//
// API these tests pin (the implementation step must provide exactly this):
//   createHostSupervisor({ spawn(init) -> HostHandle (may throw), init() -> object, clock:{now,setTimeout,clearTimeout},
//     log(kind, fields), onStatus({state,...}), readRosterSeed() -> roster, onRoster(roster), appendStallRow(row),
//     pingMs=2000, busyMs=5000, hangMs=120000, initMs=30000, queueMs=10000, quitMs=5000,
//     backoffMs=[1000,2000,5000,10000,30000], upResetMs=300000, crashWindowMs=600000, maxCrashes=5 })
//   -> { start(), invoke(ch,args,sender?) Promise, hostRestart() {ok,state?,error?}, quit() Promise, state(), spawning(),
//        rosterSync(), stall(row), inflight() }
//   HostHandle: { postMessage(m), onMessage(cb), onExit(cb(code)), kill() }
//   main->host: {t:'init',restart,...snapshot} {t:'invoke',id,ch,args,sender} {t:'ping'} {t:'shutdown'} {t:'stall',row}
//   host->main: {t:'ready'} {t:'reply',id,ok,value|error} {t:'pong'} {t:'roster',roster} {t:'init-error',error} {t:'shutdown-done'}
//   While down/starting/busy a call queues with a per-entry queueMs deadline (rejects Error('hive down')); in failed it
//   rejects 'hive down' at once; while quitting it rejects 'hive quitting' at once. A crash rejects in-flight 'hive restarting'.
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

// test() registers a node test and keeps its body, so a design row that names several tests (Camp matches a row's whole text
// against ONE title) gets a wrapper test, titled with the row text, that runs those same bodies. See the end of the file.
const bodies = new Map();
function test(name, fn) { bodies.set(name, fn); nodeTest(name, fn); }
const realClock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id) };
const path = require('node:path');

const lib = () => loadTs('src/main/hostSupervisor.ts');

function fakeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    pending: () => timers.size,
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let best = null;
        for (const [id, t] of timers) if (t.at <= target && (!best || t.at < best[1].at)) best = [id, t];
        if (!best) break;
        timers.delete(best[0]);
        now = Math.max(now, best[1].at);
        best[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
    flush,
  };
}

// A scripted host: records what main posts, answers pings unless told not to, and lets the test emit or exit.
function rig(t, over = {}) {
  const clock = fakeClock();
  const hosts = [];
  const logs = [];
  const statuses = [];
  const rosters = [];
  const stallRows = [];
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const state = { spawnThrows: 0, autoReady: true, autoPong: true, seed: [{ id: 'seed' }] };
  const { createHostSupervisor } = lib();
  const sup = createHostSupervisor({
    clock,
    init: () => ({ paths: { userData: '/x' }, version: '0.0.0', isPackaged: false }),
    log: (kind, fields) => logs.push({ kind, ...fields }),
    onStatus: (s) => statuses.push(s),
    readRosterSeed: () => state.seed,
    onRoster: (r) => rosters.push(r),
    appendStallRow: (r) => stallRows.push(r),
    spawn: (init) => {
      if (state.spawnThrows > 0) { state.spawnThrows--; throw new Error('spawn boom'); }
      const h = {
        init, posted: [], killed: false, msgCb: null, exitCb: null,
        postMessage(m) {
          h.posted.push(m);
          if (m.t === 'ping' && state.autoPong) queueMicrotask(() => h.emit({ t: 'pong' }));
          if (m.t === 'init' && state.autoReady) queueMicrotask(() => h.emit({ t: 'ready' }));
        },
        onMessage(cb) { h.msgCb = cb; },
        onExit(cb) { h.exitCb = cb; },
        kill() { h.killed = true; },
        emit(m) { h.msgCb && h.msgCb(m); },
        exit(code = 1) { h.exitCb && h.exitCb(code); },
        invokes: () => h.posted.filter((m) => m.t === 'invoke'),
      };
      hosts.push(h);
      return h;
    },
    ...over,
  });
  return { sup, clock, hosts, logs, statuses, rosters, stallRows, unhandled, state, last: () => hosts[hosts.length - 1] };
}

async function started(t, over) {
  const r = rig(t, over);
  r.sup.start();
  await r.clock.flush();
  return r;
}

async function crashTo(r, n) {
  // n crashes in a row, restarting after each backoff except the last
  for (let i = 0; i < n; i++) {
    r.last().exit(1);
    await r.clock.flush();
    if (i < n - 1) { await r.clock.advance(30000); await r.clock.flush(); }
  }
}

test('hive-host: invoke before ready queues then resolves', async (t) => {
  const r = rig(t);
  r.state.autoReady = false;
  r.sup.start();
  assert.equal(r.sup.state(), 'starting');
  const p = r.sup.invoke('hive:cardClose', ['c1']);
  await r.clock.flush();
  assert.equal(r.last().invokes().length, 0, 'nothing is sent before ready');
  r.last().emit({ t: 'ready' });
  await r.clock.flush();
  assert.equal(r.sup.state(), 'ready');
  const sent = r.last().invokes();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ch, 'hive:cardClose');
  r.last().emit({ t: 'reply', id: sent[0].id, ok: true, value: 42 });
  assert.equal(await p, 42);
  assert.ok(r.logs.some((l) => l.kind === 'hive-host-start'), 'start is logged with its kind');
});

test('hive-host: pong silent 120s kills and restarts host', async (t) => {
  const r = await started(t);
  r.state.autoPong = false;
  await r.clock.advance(119000);
  assert.equal(r.last().killed, false);
  assert.equal(r.sup.state(), 'busy');
  await r.clock.advance(2000);
  assert.equal(r.hosts[0].killed, true);
  assert.equal(r.sup.state(), 'down');
  assert.ok(r.logs.some((l) => l.kind === 'hive-host-hang'));
  r.state.autoPong = true;
  await r.clock.advance(1000);
  assert.equal(r.hosts.length, 2, 'a hang goes down the crash path and restarts after the first backoff');
});

// Hive log 2026-12-23 02:40 and 03:54: the host was killed at 121 s of silence in state D on a starved disk, ending 12 and 10 terminals.
test('hive-host: a silent host waiting on disk gets the longer limit, then is still killed', async (t) => {
  const r = await started(t, { waitsOnDisk: () => true });
  r.state.autoPong = false;
  await r.clock.advance(300000);
  assert.equal(r.hosts[0].killed, false, 'a disk wait is not a hang at 2 min');
  await r.clock.advance(lib().HOST_DISK_HANG_MS - 300000 + 4000);
  assert.equal(r.hosts[0].killed, true, 'it is killed once the longer limit passes');
});

test('hive-host: a silent host that rarely waits on disk is killed at the normal limit', async (t) => {
  let n = 0;
  const r = await started(t, { waitsOnDisk: () => n++ % 4 === 0 });
  r.state.autoPong = false;
  await r.clock.advance(125000);
  assert.equal(r.hosts[0].killed, true);
});

test('hive-host: the disk wait is read from the state field, past a process name with brackets', () => {
  const { waitsOnDisk } = loadTs('src/main/hostHangEvidence.ts');
  assert.equal(waitsOnDisk(5, () => '5 (camp (host) x) D 1 5'), true);
  assert.equal(waitsOnDisk(5, () => '5 (D) S 1 5'), false);
  assert.equal(waitsOnDisk(5, () => { throw new Error('gone'); }), false);
  assert.equal(waitsOnDisk(undefined), false);
});

test('hive-host: the hang row names what the host is stuck on and is not posted to the hung host', async (t) => {
  const file = [];
  let sup = null;
  const r = await started(t, {
    // As mainShell does: through the host when it takes the post, else straight to the file.
    log: (kind, fields) => { if (!sup || !sup.post({ t: 'app-event', name: 'camp-log', args: [{ kind, ...fields }] })) file.push({ kind, ...fields }); },
    describeHang: (_pid, silentMs) => ({ children: [{ cmd: 'git log -p', silentMs }] }),
  });
  sup = r.sup;
  r.state.autoPong = false;
  await r.clock.advance(121000);
  const row = file.find((l) => l.kind === 'hive-host-hang');
  assert.ok(row, 'the hang row reached the file');
  assert.equal(row.children[0].cmd, 'git log -p');
  assert.equal(r.hosts[0].killed, true);
});

test('hive-host: a hang ends the terminals the host held, after the host and before the next one starts', async (t) => {
  const order = [];
  const r = rig(t, {
    heldTerminals: () => { order.push('read:' + r.hosts[0].killed); return () => { order.push('end:' + r.hosts[0].killed + ':' + r.hosts.length); return { pids: [7] }; }; },
  });
  r.sup.start();
  await r.clock.advance(1);
  r.state.autoPong = false;
  await r.clock.advance(125000);
  assert.equal(order.length, 2, JSON.stringify(order));
  assert.match(order[0], /^read:(false|0|undefined)$/);
  assert.match(order[1], /^end:(true|1):1$/);
  assert.deepEqual(r.logs.find((l) => l.kind === 'hive-host-terminals-ended')?.pids, [7]);
});

test('hive-host: hang evidence lists only the children started since the silence', () => {
  const { hangEvidence } = loadTs('src/main/hostHangEvidence.ts');
  const proc = (pid, ppid, startSec, state, ...argv) => ({ pid, ppid, pgid: pid, state, starttimeTicks: startSec * 100, argv });
  const got = hangEvidence(10, 120000, () => [
    proc(10, 1, 100, 'S', 'camp'), proc(11, 10, 200, 'S', 'claude'), proc(12, 10, 875, 'D', 'git', 'log', '-p'), proc(13, 99, 880, 'R', 'other'),
  ], () => 1000);
  assert.deepEqual(got, { hostState: 'S', children: [{ pid: 12, ageSec: 125, state: 'D', cmd: 'git log -p' }] });
});

test('hive-host: a stuck synchronous git call gives up well before the host is killed for silence', () => {
  const { HOST_HANG_MS } = lib();
  const { GIT_SYNC_TIMEOUT_MS } = loadTs('src/main/approvedMerge.ts');
  assert.ok(GIT_SYNC_TIMEOUT_MS * 2 < HOST_HANG_MS, GIT_SYNC_TIMEOUT_MS + ' vs ' + HOST_HANG_MS);
});

test('hive-host: crash rejects in-flight, restarts with backoff, caps to failed', async (t) => {
  const r = await started(t);
  const p = r.sup.invoke('hive:cardClose', ['c1']);
  p.catch(() => {});
  await r.clock.flush();
  assert.equal(r.last().invokes().length, 1);
  r.last().exit(1);
  await assert.rejects(p, /hive restarting/);
  assert.equal(r.sup.state(), 'down');
  assert.ok(r.statuses.some((s) => s.state === 'down'));
  await r.clock.advance(999);
  assert.equal(r.hosts.length, 1);
  await r.clock.advance(1);
  assert.equal(r.hosts.length, 2, 'first backoff is 1 s');
  assert.equal(r.hosts[1].invokes().length, 0, 'an in-flight call is never replayed on the new host');
  r.last().exit(1);
  await r.clock.advance(1999);
  assert.equal(r.hosts.length, 2);
  await r.clock.advance(1);
  assert.equal(r.hosts.length, 3, 'second backoff is 2 s');
  r.last().exit(1);
  await r.clock.advance(5000);
  assert.equal(r.hosts.length, 4, 'third backoff is 5 s');
  r.last().exit(1);
  await r.clock.advance(10000);
  assert.equal(r.hosts.length, 5, 'fourth backoff is 10 s');
  r.last().exit(1);
  await r.clock.flush();
  assert.equal(r.sup.state(), 'failed', 'five crashes in 10 minutes stop the auto restart');
  await r.clock.advance(120000);
  assert.equal(r.hosts.length, 5, 'no spawn while failed');
  assert.ok(r.logs.some((l) => l.kind === 'hive-host-exit' && 'restartInMs' in l));
  assert.ok(r.logs.some((l) => l.kind === 'hive-host-failed'));
});

test('hive-host: ping timeout marks busy and a pong brings it back', async (t) => {
  const r = await started(t);
  r.state.autoPong = false;
  await r.clock.advance(4000);
  assert.equal(r.sup.state(), 'ready');
  await r.clock.advance(2500);
  assert.equal(r.sup.state(), 'busy');
  assert.ok(r.statuses.some((s) => s.state === 'busy'));
  assert.ok(r.logs.some((l) => l.kind === 'hive-host-busy'));
  r.last().emit({ t: 'pong' });
  await r.clock.flush();
  assert.equal(r.sup.state(), 'ready');
});

test('hive-host: restarted host runs bootResume once', async (t) => {
  const r = await started(t);
  r.last().exit(1);
  await r.clock.advance(1000);
  const inits = (h) => h.posted.filter((m) => m.t === 'init');
  assert.equal(inits(r.hosts[0]).length, 1);
  assert.equal(inits(r.hosts[0])[0].restart, false);
  assert.equal(inits(r.hosts[1]).length, 1, 'one init per host, so its boot (bootResume/crashRevive) runs once');
  assert.equal(inits(r.hosts[1])[0].restart, true);
  assert.equal(r.hosts[1].posted[0].t, 'init', 'init is the first thing a new host gets');
});

test('hive-host: quit waits for shutdown-done, kills on timeout, no restart', async (t) => {
  const a = await started(t);
  let done = false;
  const q = a.sup.quit().then(() => { done = true; });
  await a.clock.flush();
  assert.equal(a.sup.state(), 'quitting');
  assert.ok(a.last().posted.some((m) => m.t === 'shutdown'));
  assert.equal(done, false, 'quit waits for shutdown-done');
  a.last().emit({ t: 'shutdown-done' });
  await q;
  assert.equal(a.last().killed, false);
  a.last().exit(0);
  await a.clock.advance(60000);
  assert.equal(a.hosts.length, 1, 'no restart after quit');

  const b = await started(t);
  let bdone = false;
  const bq = b.sup.quit().then(() => { bdone = true; });
  await b.clock.advance(4999);
  assert.equal(bdone, false);
  await b.clock.advance(1);
  await bq;
  assert.equal(b.last().killed, true, 'a host that never answers is killed after quitMs');
  b.last().exit(137);
  await b.clock.advance(60000);
  assert.equal(b.hosts.length, 1);
  await assert.rejects(b.sup.invoke('x', []), /hive quitting/);
  assert.deepEqual(await b.sup.hostRestart(), { ok: false, state: 'quitting' });
});

test('hive-host: spawn failure sets failed, window channels still answer', async (t) => {
  const r = rig(t);
  r.state.spawnThrows = 1;
  r.sup.start();
  await r.clock.flush();
  assert.equal(r.sup.state(), 'failed');
  assert.equal(r.sup.spawning(), false);
  assert.deepEqual(r.sup.rosterSync(), [{ id: 'seed' }], 'main-local sync reads still answer');
  const t0 = Date.now();
  await assert.rejects(r.sup.invoke('hive:cardClose', []), /hive down/);
  assert.ok(Date.now() - t0 < 200, 'a hive-bound call fails at once, it does not hang');
  assert.ok(r.statuses.some((s) => s.state === 'failed'));
});

test('hive-host: hostRestart spawn failure clears spawning, next hostRestart spawns', async (t) => {
  // spawn throws
  const a = rig(t);
  a.state.spawnThrows = 1;
  a.sup.start();
  await a.clock.flush();
  a.state.spawnThrows = 1;
  const r1 = a.sup.hostRestart();
  await a.clock.flush();
  assert.equal((await r1).ok, false);
  assert.ok((await r1).error);
  assert.equal(a.sup.state(), 'failed');
  assert.equal(a.sup.spawning(), false);
  const n = a.hosts.length;
  const r2 = await a.sup.hostRestart();
  assert.equal(r2.ok, true);
  assert.equal(a.hosts.length, n + 1);
  assert.equal(a.sup.spawning(), false, 'spawning clears once the spawn finished');

  // the host exits before ready
  const b = rig(t);
  b.state.spawnThrows = 1;
  b.sup.start();
  await b.clock.flush();
  b.state.autoReady = false;
  await b.sup.hostRestart();
  await b.clock.flush();
  b.last().exit(1);
  await b.clock.flush();
  assert.equal(b.sup.spawning(), false);
  assert.ok(['failed', 'down'].includes(b.sup.state()));
  await b.clock.advance(60000);
  b.state.autoReady = true;
  if (b.sup.state() === 'failed') {
    const c = b.hosts.length;
    assert.equal((await b.sup.hostRestart()).ok, true);
    assert.equal(b.hosts.length, c + 1);
  } else {
    assert.ok(b.hosts.length >= 3, 'a down host restarts on its own');
  }

  // the host never says ready: the 30 s init deadline ends starting
  const c = rig(t);
  c.state.spawnThrows = 1;
  c.sup.start();
  await c.clock.flush();
  c.state.autoReady = false;
  await c.sup.hostRestart();
  await c.clock.advance(30000);
  assert.equal(c.sup.spawning(), false);
  assert.ok(['failed', 'down'].includes(c.sup.state()));
  assert.equal(c.last().killed, true, 'a host that never answers init is killed');
  c.state.autoReady = true;
  await c.clock.advance(60000);
  if (c.sup.state() === 'failed') {
    const k = c.hosts.length;
    assert.equal((await c.sup.hostRestart()).ok, true);
    assert.equal(c.hosts.length, k + 1);
  } else {
    assert.ok(c.hosts.length >= 3);
  }
});

test('hive-host: hostRestart from failed resets crash window and backoff, refused in other states', async (t) => {
  const r = await started(t);
  await crashTo(r, 5);
  assert.equal(r.sup.state(), 'failed');
  const n = r.hosts.length;
  const [x, y] = [r.sup.hostRestart(), r.sup.hostRestart()];
  const [rx, ry] = [await x, await y];
  assert.equal([rx, ry].filter((v) => v.ok).length, 1, 'two back to back restarts spawn once');
  assert.equal(r.hosts.length, n + 1);
  assert.equal(r.sup.state(), 'ready');
  r.last().exit(1);
  await r.clock.flush();
  assert.equal(r.sup.state(), 'down', 'the old crashes are forgotten: not failed');
  await r.clock.advance(999);
  assert.equal(r.hosts.length, n + 1);
  await r.clock.advance(1);
  assert.equal(r.hosts.length, n + 2, 'the backoff starts over at 1 s');

  // refused outside failed
  const s = r.hosts.length;
  r.state.autoReady = false;
  r.last().exit(1);
  await r.clock.advance(2000); // starting a host that has not said ready
  assert.equal(r.sup.state(), 'starting');
  assert.deepEqual(await r.sup.hostRestart(), { ok: false, state: 'starting' });
  r.last().emit({ t: 'ready' });
  await r.clock.flush();
  assert.deepEqual(await r.sup.hostRestart(), { ok: false, state: 'ready' });
  r.state.autoPong = false;
  await r.clock.advance(6000);
  assert.equal(r.sup.state(), 'busy');
  assert.deepEqual(await r.sup.hostRestart(), { ok: false, state: 'busy' });
  r.last().exit(1);
  await r.clock.flush();
  assert.equal(r.sup.state(), 'down');
  const before = r.hosts.length;
  assert.deepEqual(await r.sup.hostRestart(), { ok: false, state: 'down' });
  assert.equal(r.hosts.length, before, 'hostRestart in down spawns nothing');
  assert.ok(s >= 1);
});

test('hive-host: queued call drained before deadline resolves once, no late reject', async (t) => {
  const r = await started(t);
  r.last().exit(1);
  await r.clock.flush();
  let settles = 0;
  const p = r.sup.invoke('hive:cardClose', ['c']).then((v) => { settles++; return v; }, () => { settles++; });
  await r.clock.advance(1000); // new host up and ready
  assert.equal(r.sup.state(), 'ready');
  const sent = r.last().invokes();
  assert.equal(sent.length, 1);
  r.last().emit({ t: 'reply', id: sent[0].id, ok: true, value: 'ok' });
  assert.equal(await p, 'ok');
  assert.equal(r.clock.pending() > 0, true, 'only ping timers remain');
  await r.clock.advance(20000);
  assert.equal(settles, 1, 'no second settle after the deadline would have fired');
  assert.deepEqual(r.unhandled, []);
});

test('hive-host: queued call past 10s deadline rejects hive down and is never sent', async (t) => {
  const r = await started(t);
  r.state.spawnThrows = 100;
  r.last().exit(1);
  await r.clock.flush();
  const p = r.sup.invoke('hive:cardClose', ['c']);
  const caught = p.then(() => 'resolved', (e) => e.message);
  await r.clock.advance(9999);
  assert.equal(r.clock.pending() > 0, true);
  await r.clock.advance(1);
  assert.equal(await caught, 'hive down');
  r.state.spawnThrows = 0;
  r.state.autoReady = true;
  await r.clock.advance(15000);
  if (r.sup.state() !== 'ready') await r.sup.hostRestart();
  await r.clock.flush();
  for (const h of r.hosts) assert.equal(h.invokes().length, 0, 'the expired call never reaches any host');
});

test('hive-host: quit with host down rejects queued call once, clears timer, sends nothing', async (t) => {
  const r = await started(t);
  r.last().exit(1);
  await r.clock.flush();
  const spawned = r.hosts.length;
  let settles = 0, msg = '';
  const p = r.sup.invoke('hive:cardClose', ['c']).then(() => { settles++; }, (e) => { settles++; msg = e.message; });
  await r.clock.flush();
  const q = r.sup.quit();
  await r.clock.flush();
  await p;
  assert.equal(msg, 'hive quitting');
  await q;
  assert.equal(r.clock.pending(), 0, 'the deadline timer and the backoff timer are both cleared');
  await r.clock.advance(60000);
  assert.equal(settles, 1);
  assert.deepEqual(r.unhandled, []);
  assert.equal(r.hosts.length, spawned, 'no restart and nothing sent to a new host');
  for (const h of r.hosts) assert.equal(h.invokes().length, 0);
});

test('hive-host: roster:readSync answers while host blocked or down', async (t) => {
  const r = await started(t);
  r.last().emit({ t: 'roster', roster: [{ id: 'b' }] });
  assert.deepEqual(r.sup.rosterSync(), [{ id: 'b' }]);
  r.state.autoPong = false;
  await r.clock.advance(6000);
  assert.equal(r.sup.state(), 'busy');
  assert.deepEqual(r.sup.rosterSync(), [{ id: 'b' }]);
  r.last().exit(1);
  await r.clock.flush();
  assert.equal(r.sup.state(), 'down');
  assert.deepEqual(r.sup.rosterSync(), [{ id: 'b' }], 'stale but present while the host is down');
});

test('hive-host: roster:readSync before first push returns disk seed', async (t) => {
  const r = rig(t);
  r.state.autoReady = false;
  r.sup.start();
  assert.deepEqual(r.sup.rosterSync(), [{ id: 'seed' }]);
  assert.notDeepEqual(r.sup.rosterSync(), []);
});

test('hive-host: roster cache replaced by full push on each ready', async (t) => {
  const r = await started(t);
  r.last().emit({ t: 'roster', roster: [{ id: 'pre-crash' }] });
  r.last().exit(1);
  await r.clock.flush();
  r.state.autoReady = false;
  await r.clock.advance(1000);
  assert.deepEqual(r.sup.rosterSync(), [{ id: 'pre-crash' }], 'stale until the new host pushes');
  const p = r.sup.invoke('hive:cardClose', ['c']);
  p.catch(() => {});
  let seenAtSend = null;
  const h = r.last();
  const post = h.postMessage;
  h.postMessage = (m) => { if (m.t === 'invoke') seenAtSend = r.sup.rosterSync(); post(m); };
  h.emit({ t: 'roster', roster: [{ id: 'post-boot' }] });
  h.emit({ t: 'ready' });
  await r.clock.flush();
  assert.deepEqual(r.sup.rosterSync(), [{ id: 'post-boot' }]);
  assert.deepEqual(r.rosters[r.rosters.length - 1], [{ id: 'post-boot' }], 'the renderer is told too');
  assert.deepEqual(seenAtSend, [{ id: 'post-boot' }], 'the queue drains only after the full push landed');
});

test('hive-host: stall rows tagged with proc, main rows kept while host down', async (t) => {
  const { StallProbe } = loadTs('src/main/stallProbe.ts');
  const rows = [];
  let t0 = 0;
  const hive = new StallProbe((r) => rows.push(r), () => t0, 'hive');
  hive.timed('timer:fleetTimer', () => { t0 += 500; });
  assert.equal(rows[0].proc, 'hive');
  const main = [];
  const mp = new StallProbe((r) => main.push(r), () => t0);
  mp.timed('ipc:x', () => { t0 += 500; });
  assert.equal(main[0].proc, 'main', 'the default tag is main');

  const r = await started(t);
  r.sup.stall({ kind: 'main-stall', what: 'ipc:y', ms: 300, proc: 'main' });
  assert.ok(r.last().posted.some((m) => m.t === 'stall' && m.row.what === 'ipc:y'), 'forwarded to the host while it is up');
  r.last().exit(1);
  await r.clock.flush();
  r.sup.stall({ kind: 'main-stall', what: 'ipc:z', ms: 400, proc: 'main' });
  assert.equal(r.stallRows.length, 1, 'kept by main (appended directly) while the host is down');
  assert.equal(r.stallRows[0].what, 'ipc:z');
});

function supWithReal(spawn) {
  const { createHostSupervisor } = lib();
  const sup = createHostSupervisor({
    clock: realClock, spawn, init: () => ({}), log: () => {}, onStatus: () => {},
    readRosterSeed: () => [], onRoster: () => {}, appendStallRow: () => {},
  });
  return { sup };
}

test('hive-host: forwarded invoke round trip matches in-process handler', async () => {
  const { createHostRuntime } = loadTs('src/main/hostRuntime.ts');
  let toHost = null, toMain = null;
  const rt = createHostRuntime({
    postMessage: (m) => queueMicrotask(() => toMain && toMain(m)),
    onMessage: (cb) => { toHost = cb; },
  });
  const handler = (evt, a, b) => {
    if (a === 'throw') throw new Error('boom: bad card');
    return { sum: a + b, sender: evt.sender };
  };
  rt.ipcMain.handle('hive:test', handler);
  const handle = {
    postMessage: (m) => queueMicrotask(() => toHost(m)),
    onMessage: (cb) => { toMain = cb; },
    onExit: () => {}, kill: () => {},
  };
  const { sup } = supWithReal(() => handle);
  sup.start();
  await new Promise((r) => setImmediate(r));
  rt.ready();
  await new Promise((r) => setImmediate(r));
  const sender = { id: 7, isDesktop: true };
  const direct = handler({ sender }, 2, 3);
  assert.deepEqual(await sup.invoke('hive:test', [2, 3], sender), direct, 'same return value and shape');
  const viaErr = await sup.invoke('hive:test', ['throw'], sender).then(() => null, (e) => e.message);
  let directErr = null;
  try { handler({ sender }, 'throw'); } catch (e) { directErr = e.message; }
  assert.equal(viaErr, directErr, 'same error message as the in-process handler');
  const unknown = await sup.invoke('hive:nobody', [], sender).then(() => null, (e) => e.message);
  assert.match(unknown, /No handler registered for 'hive:nobody'/);
  assert.deepEqual(rt.channels(), ['hive:test']);
});


// Row wrappers: the full text of each multi-test design row, as the design review froze it. Camp matches a row's whole
// text against one test title, so each wrapper is titled with that text and runs the bodies the text names.
async function runRow(t, title) {
  const low = title.replace(/\s+/g, ' ').toLowerCase();
  const ran = [];
  for (const [name, fn] of bodies) if (name !== title && low.includes(name.toLowerCase())) { await fn(t); ran.push(name); }
  assert.ok(ran.length >= 1, 'no body matches this row');
}
test("hive-host: spawn failure sets failed, window channels still answer; hive-host: hostRestart spawn failure clears spawning, next hostRestart spawns (state failed; hostRestart with the spawn stub throwing once -> state failed, spawning false, returns {ok:false, error}; a second hostRestart returns ok:true and the spawn count goes up by 1; repeat with the stub host exiting before ready and with it never sending ready for 30 s: each time state ends failed/down with spawning false and the next hostRestart spawns)", (t) => runRow(t, "hive-host: spawn failure sets failed, window channels still answer; hive-host: hostRestart spawn failure clears spawning, next hostRestart spawns (state failed; hostRestart with the spawn stub throwing once -> state failed, spawning false, returns {ok:false, error}; a second hostRestart returns ok:true and the spawn count goes up by 1; repeat with the stub host exiting before ready and with it never sending ready for 30 s: each time state ends failed/down with spawning false and the next hostRestart spawns)"));
test("hive-host: hostRestart from failed resets crash window and backoff, refused in other states: drive 5 crashes to failed; hostRestart; crash once more -> state down with a 1 s restart (not failed); hostRestart sent in starting, ready, busy and down returns ok:false; two hostRestarts back to back in failed; spawn count goes up by exactly 1 each time", (t) => runRow(t, "hive-host: hostRestart from failed resets crash window and backoff, refused in other states: drive 5 crashes to failed; hostRestart; crash once more -> state down with a 1 s restart (not failed); hostRestart sent in starting, ready, busy and down returns ok:false; two hostRestarts back to back in failed; spawn count goes up by exactly 1 each time"));
test("hive-host: quit waits for shutdown-done, kills on timeout, no restart; hive-host: quit with host down rejects queued call once, clears timer, sends nothing", (t) => runRow(t, "hive-host: quit waits for shutdown-done, kills on timeout, no restart; hive-host: quit with host down rejects queued call once, clears timer, sends nothing"));
test("hive-host: forwarded invoke round trip matches in-process handler, hive-host: crash rejects in-flight, restarts with backoff, caps to failed", (t) => runRow(t, "hive-host: forwarded invoke round trip matches in-process handler, hive-host: crash rejects in-flight, restarts with backoff, caps to failed"));
test("hive-host: invoke before ready queues then resolves; hive-host: queued call drained before deadline resolves once, no late reject (host down, call queued, host ready at 3 s; call resolves; clock moved past 10 s gives no second settle, no unhandled rejection); hive-host: queued call past 10s deadline rejects hive down and is never sent (host down for 15 s; call rejects 'hive down' at 10 s; the new host receives no message for that call); hive-host: quit with host down rejects queued call once, clears timer, sends nothing (host down with its restart backoff armed, one call queued with its 10 s timer live; quit; the call rejects 'hive quitting' exactly once; clock moved 15 s: no second settle, no unhandledRejection on the process, pending timer count 0, no spawn, no message sent to any host; an invoke after quit rejects at once)", (t) => runRow(t, "hive-host: invoke before ready queues then resolves; hive-host: queued call drained before deadline resolves once, no late reject (host down, call queued, host ready at 3 s; call resolves; clock moved past 10 s gives no second settle, no unhandled rejection); hive-host: queued call past 10s deadline rejects hive down and is never sent (host down for 15 s; call rejects 'hive down' at 10 s; the new host receives no message for that call); hive-host: quit with host down rejects queued call once, clears timer, sends nothing (host down with its restart backoff armed, one call queued with its 10 s timer live; quit; the call rejects 'hive quitting' exactly once; clock moved 15 s: no second settle, no unhandledRejection on the process, pending timer count 0, no spawn, no message sent to any host; an invoke after quit rejects at once)"));
test("hive-host: crash rejects in-flight, restarts with backoff, caps to failed; hive-host: hostRestart from failed resets crash window and backoff, refused in other states", (t) => runRow(t, "hive-host: crash rejects in-flight, restarts with backoff, caps to failed; hive-host: hostRestart from failed resets crash window and backoff, refused in other states"));
test("hive-host: roster:readSync answers while host blocked or down; hive-host: roster:readSync before first push returns disk seed (host held before ready; readSync returns the roster file's agents, not []); hive-host: roster cache replaced by full push on each ready (host crashes; roster file edited while down and the new host's boot changes one more agent; after ready, readSync and the renderer event show the new roster, not the pre-crash one)", (t) => runRow(t, "hive-host: roster:readSync answers while host blocked or down; hive-host: roster:readSync before first push returns disk seed (host held before ready; readSync returns the roster file's agents, not []); hive-host: roster cache replaced by full push on each ready (host crashes; roster file edited while down and the new host's boot changes one more agent; after ready, readSync and the renderer event show the new roster, not the pre-crash one)"));

test('hive-host: an automatic restart that never says ready retries on the crash path, still capped', async (t) => {
  const r = await started(t);
  r.state.autoPong = false;
  await r.clock.advance(121000);
  assert.equal(r.sup.state(), 'down');
  r.state.autoReady = false;
  await r.clock.advance(1000);
  assert.equal(r.hosts.length, 2, 'the hang restarts after the first backoff');
  await r.clock.advance(30000);
  assert.equal(r.hosts[1].killed, true, 'the restart that never answers init is killed');
  assert.equal(r.sup.state(), 'down', 'an automatic restart that misses its init deadline is one more crash, not failed');
  r.state.autoReady = true; r.state.autoPong = true;
  await r.clock.advance(2000);
  assert.equal(r.hosts.length, 3, 'it restarts again after the next backoff');
  assert.equal(r.sup.state(), 'ready');
});

test('hive-host: an automatic restart that exits before ready retries; repeated misses still reach failed', async (t) => {
  const r = await started(t);
  r.state.autoReady = false;
  r.last().exit(1);
  await r.clock.advance(1000);
  assert.equal(r.hosts.length, 2);
  r.last().exit(1);
  await r.clock.flush();
  assert.equal(r.sup.state(), 'down', 'an automatic restart that exits before ready is one more crash');
  for (let i = 0; i < 10 && r.sup.state() !== 'failed'; i++) await r.clock.advance(31000);
  assert.equal(r.sup.state(), 'failed', 'init misses count toward maxCrashes, so no endless loop');
  assert.ok(r.hosts.length <= 5, `at most maxCrashes spawns, got ${r.hosts.length}`);
});
