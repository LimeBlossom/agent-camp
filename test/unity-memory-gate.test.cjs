'use strict';
// Unity runs on a fake child (no fork) and the broker's disk is a fake fs.

const test = require('node:test');
const assert = require('node:assert/strict');
let fs; // the current test's fake disk
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { fakeCgroup, pressure } = require('../test-support/fake-cgroup.cjs');

const {
  UnityBroker,
  listUnityProcesses,
  UNITY_MAX_CONCURRENT_DEFAULT,
  UNITY_AGENT_COOLDOWN_DEFAULT_SEC,
  UNITY_MACHINE_INSTANCE_LIMIT,
  UNITY_MIN_MEM_AVAILABLE_GB_DEFAULT,
  UNITY_MAX_MEM_PSI_AVG10_DEFAULT
} = loadTs('src/main/unityBroker.ts');

const WAIT_RAN_CEILING_MS = 60_000; // only turns a real hang into a failure
const linuxOnly = { skip: process.platform !== 'linux' };

const FILE_STAMP_MS = Date.parse('2026-11-21T05:00:00Z');

// Each test gets a fresh fake disk (installed under the broker and the asset mounts) and a root path on it.
function tmp(t, prefix) {
  fs = installFakeDisk(t, FILE_STAMP_MS);
  return '/fake/' + prefix;
}

// The stand-in Unity is a scripted fake child: a run stays "running" until the test lets it go.
function harness(t, deps = {}) {
  const home = tmp(t, 'md-unity-mem-');
  // Like the release file it replaces, letGo is sticky: runs spawned after it exit at once.
  let open = false;
  const exitChild = (c) => { if (!c.released) { c.released = true; c.emit('exit', 0, null); } };
  const letGoAll = () => { open = true; for (const c of fio.children) exitChild(c); };
  const fio = fakeBrokerIo({ onSpawn: (c) => { if (open) setImmediate(() => exitChild(c)); } });
  t.after(() => { letGoAll(); });
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const projects = ['G1', 'G2', 'G3', 'G4'].map((n) => {
    const p = path.join(ws, n);
    fs.mkdirSync(path.join(p, 'ProjectSettings'), { recursive: true });
    fs.writeFileSync(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
    return p;
  });
  const agents = ['a1', 'a2', 'a3', 'a4'];
  for (const a of agents) fs.mkdirSync(path.join(hive, 'agents', a, 'unity-requests'), { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '', { mode: 0o755 });
  const notes = [];
  const logs = [];
  const clock = { now: Date.parse('2026-11-21T05:00:00Z') };
  const broker = new UnityBroker({
    hiveRoot: () => hive,
    agent: (id) => (agents.includes(id) ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    io: fio.io,
    packageCacheSource: () => null, // no package seeding, so no git probe of the project
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    now: () => clock.now,
    unityProcesses: () => [],
    ...deps
  });
  let n = 0;
  const request = (agent, project) => {
    const f = path.join(hive, 'agents', agent, 'unity-requests', `r${++n}.json`);
    fs.writeFileSync(f, JSON.stringify({ project, args: ['-quit'] }));
    return f;
  };
  const ranCount = () => fio.children.length;
  const waitRan = async (k) => {
    const deadline = Date.now() + WAIT_RAN_CEILING_MS;
    while (ranCount() < k && Date.now() < deadline) await new Promise((r) => setImmediate(r));
    assert.equal(ranCount(), k, `${k} Unity runs started`);
  };
  const letGo = letGoAll;
  return { home, hive, projects, broker, notes, logs, clock, request, ranCount, waitRan, letGo };
}


// Raw /proc text, as the kernel prints it. The broker parses these; tests inject them.
const GB_KB = 1024 * 1024;
const meminfo = (availGb) => `MemTotal:       32616704 kB\nMemFree:         1000000 kB\nMemAvailable:   ${Math.round(availGb * GB_KB)} kB\nBuffers:          100000 kB\n`;
/** A cgroup tree whose unity.slice alone reports this pressure. */
const slicePsi = (avg10) => { const cg = fakeCgroup(); cg.group('unity.slice', { avg10, highGb: 12 }); return cg.io; };
const ample = { readMeminfo: () => meminfo(20), cgroupIo: slicePsi(0) };

test('defaults: hold under 8 GB MemAvailable or unity.slice pressure some avg10 over 10', () => {
  assert.equal(UNITY_MIN_MEM_AVAILABLE_GB_DEFAULT, 8);
  assert.equal(UNITY_MAX_MEM_PSI_AVG10_DEFAULT, 10);
});

test('MemAvailable under the threshold defers, leaves the request queued, and names value and threshold', linuxOnly, async (t) => {
  const h = harness(t, { ...ample, readMeminfo: () => meminfo(5.2) });
  h.letGo();
  const f = h.request('a1', h.projects[0]);
  const out = await h.broker.handle('a1', f);
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /MemAvailable 5\.2 GB < 8 GB/);
  assert.equal(fs.existsSync(f), true, 'deferred, not failed');
  assert.equal(fs.existsSync(path.join(path.dirname(f), '.failed', path.basename(f))), false);
  assert.equal(h.ranCount(), 0, 'Unity never started');
});

test('unity.slice pressure over the threshold defers, naming the signal, value and threshold', linuxOnly, async (t) => {
  const h = harness(t, { ...ample, cgroupIo: slicePsi(14.2) });
  h.letGo();
  const f = h.request('a1', h.projects[0]);
  const out = await h.broker.handle('a1', f);
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /unity\.slice pressure some avg10 14\.2 > 10/);
  assert.equal(fs.existsSync(f), true);
  assert.equal(h.ranCount(), 0);
});

test('the agent is told once why its request waits, quoting the measured value', linuxOnly, async (t) => {
  const h = harness(t, { ...ample, readMeminfo: () => meminfo(5.2) });
  h.letGo();
  const f = h.request('a1', h.projects[0]);
  await h.broker.handle('a1', f);
  await h.broker.handle('a1', f);
  assert.equal(h.notes.length, 1, JSON.stringify(h.notes));
  assert.match(h.notes[0].body, /MemAvailable 5\.2 GB < 8 GB/);
});

test('starts when both signals clear, and a deferred request is released once memory recovers', linuxOnly, async (t) => {
  const mem = { gb: 5.2 };
  const h = harness(t, { ...ample, readMeminfo: () => meminfo(mem.gb) });
  h.letGo();
  const f = h.request('a1', h.projects[0]);
  assert.equal((await h.broker.handle('a1', f)).status, 'deferred');
  mem.gb = 12;
  h.letGo();
  const out = await h.broker.handle('a1', f);
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
});

test('exactly at the thresholds does not hold (below / above only)', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: () => meminfo(8), cgroupIo: slicePsi(10) });
  h.letGo();
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'done');
});

test('the existing cooldown and cap checks answer before the memory gate', linuxOnly, async (t) => {
  const h = harness(t, { ...ample, readMeminfo: () => meminfo(1), maxConcurrent: () => 0 });
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /cap 0/);
});

test('a reader that throws never blocks a run: it logs a warning and falls back to the existing checks', linuxOnly, async (t) => {
  const h = harness(t, {
    readMeminfo: () => { throw new Error('ENOENT: /proc/meminfo'); },
    cgroupIo: { read: () => { throw new Error('EACCES: cgroup'); }, list: () => [] }
  });
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.ok(h.logs.some((e) => /warn/i.test(String(e.kind)) && /mem/i.test(JSON.stringify(e))), JSON.stringify(h.logs));
});

test('unparseable /proc text is treated like a reader error, not as zero memory', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: () => 'garbage\n', cgroupIo: { read: () => '', list: () => [] } });
  h.letGo();
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'done');
});

test('one failing reader leaves the other signal in force', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: () => { throw new Error('boom'); }, cgroupIo: slicePsi(30) });
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /unity\.slice pressure some avg10 30(\.0)? > 10/);
});

test('config thresholds are read at each request and override the defaults', linuxOnly, async (t) => {
  const cfg = { gb: 4, psi: 50 };
  const h = harness(t, {
    agentCooldownSec: () => 0,
    readMeminfo: () => meminfo(5.2), cgroupIo: slicePsi(14.2),
    minMemAvailableGb: () => cfg.gb, maxMemPressureAvg10: () => cfg.psi
  });
  h.letGo();
  h.letGo();
  const first = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(first.status, 'done', 'loosened thresholds let 5.2 GB / PSI 14.2 start');
  cfg.gb = 6;
  const f2 = h.request('a2', h.projects[1]);
  const second = await h.broker.handle('a2', f2);
  assert.equal(second.status, 'deferred');
  assert.match(second.reason, /MemAvailable 5\.2 GB < 6 GB/);
  cfg.gb = 4; cfg.psi = 12;
  const third = await h.broker.handle('a2', f2);
  assert.equal(third.status, 'deferred');
  assert.match(third.reason, /unity\.slice pressure some avg10 14\.2 > 12/);
});

test('a threshold of 0 disables that signal', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: () => meminfo(0.5), cgroupIo: slicePsi(99),
    minMemAvailableGb: () => 0, maxMemPressureAvg10: () => 0 });
  h.letGo();
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'done');
});

test('the two memory thresholds reach the broker from the live config', () => {
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  let cfg = { unityMinMemAvailableGb: 6, unityMaxMemPressureAvg10: 25 };
  const deps = unityBrokerConfigDeps(() => cfg);
  assert.equal(deps.minMemAvailableGb(), 6);
  assert.equal(deps.maxMemPressureAvg10(), 25);
  cfg = { ...cfg, unityMinMemAvailableGb: 8 };
  assert.equal(deps.minMemAvailableGb(), 8);
});

const MACHINE_PSI = () => pressure(80); // /proc/pressure/memory while one worker sat at its own limit; no longer read
const WORKER = 'agents.slice/camp-agent-a1-100-200-3.scope';

test('a worker scope at its own limit with plenty free does not hold Unity, whatever the machine-wide pressure reads', linuxOnly, async (t) => {
  const cg = fakeCgroup();
  cg.group(WORKER, { avg10: 80, gb: 8 });
  const h = harness(t, { readMeminfo: () => meminfo(20), readMemoryPressure: MACHINE_PSI, cgroupIo: cg.io });
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).status, 'done');
});

test('pressure in unity.slice that comes only from a run at its own limit does not hold the next one', linuxOnly, async (t) => {
  const cg = fakeCgroup();
  cg.group('unity.slice', { avg10: 40, gb: 6, highGb: 12 });
  cg.group('unity.slice/unity-broker-1-a.scope', { avg10: 45, gb: 4, highGb: 4 });
  cg.group('unity.slice/unity-broker-2-b.scope', { avg10: 0, gb: 1, highGb: 4 });
  const h = harness(t, { ...ample, cgroupIo: cg.io });
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).status, 'done');
});

test('unity.slice at its own limit, or a stalled run below its limit, still holds', linuxOnly, async (t) => {
  for (const [sliceGb, scopeGb] of [[12, 4], [6, 2]]) {
    const cg = fakeCgroup();
    cg.group('unity.slice', { avg10: 40, gb: sliceGb, highGb: 12 });
    cg.group('unity.slice/unity-broker-1-a.scope', { avg10: 45, gb: scopeGb, highGb: 4 });
    const h = harness(t, { ...ample, cgroupIo: cg.io });
    const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
    assert.equal(out.status, 'deferred', `slice ${sliceGb} GB, run ${scopeGb} GB`);
    assert.match(out.reason, /unity\.slice pressure some avg10 40\.0 > 10/);
  }
});

const MINUTE_MS = 60_000;

/** A worker at its limit running a test runner group of 3 processes beside its own shell. */
function cappedWorker(avg = 60) {
  const cg = fakeCgroup();
  cg.group(WORKER, { avg10: avg, gb: 8 });
  cg.proc(WORKER, 11, { pgrp: 11, gb: 0.5, cmd: 'claude --resume' });
  for (const pid of [21, 22, 23]) cg.proc(WORKER, pid, { pgrp: 21, gb: 2, cmd: 'node --test test/a.test.cjs' });
  return cg;
}

async function ticks(h, minutes) {
  for (let i = 0; i < minutes; i++) { await h.broker.tick(); h.clock.now += MINUTE_MS; }
}

test('a worker that stays at its own limit is told once, with its largest process group', linuxOnly, async (t) => {
  const cg = cappedWorker();
  const h = harness(t, { ...ample, cgroupIo: cg.io });
  await ticks(h, 4);
  assert.deepEqual(h.notes, [], 'a few minutes at the limit is not yet worth a mail');
  await ticks(h, 20);
  assert.equal(h.notes.length, 1, JSON.stringify(h.notes));
  assert.equal(h.notes[0].id, 'a1');
  assert.match(h.notes[0].body, /8 GB/);
  assert.match(h.notes[0].body, /node --test test\/a\.test\.cjs.*3 processes, 6\.0 GB/);
  assert.equal(h.notes[0].body.includes('\n'), false, 'one line');
});

test('a scope that drops below its limit starts its count again, and the Boss gets no notice', linuxOnly, async (t) => {
  const cg = cappedWorker();
  const h = harness(t, { ...ample, cgroupIo: cg.io });
  await ticks(h, 4);
  cg.group(WORKER, { avg10: 0, gb: 3 });
  await ticks(h, 1);
  cg.group(WORKER, { avg10: 60, gb: 8 });
  await ticks(h, 4);
  assert.deepEqual(h.notes, []);

  const boss = harness(t, { ...ample, cgroupIo: cappedWorker().io, bossId: () => 'a1' });
  await ticks(boss, 20);
  assert.deepEqual(boss.notes, []);
});
