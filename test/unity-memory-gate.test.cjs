'use strict';
// Unity runs on a fake child (no fork) and the broker's disk is a fake fs.

const test = require('node:test');
const assert = require('node:assert/strict');
let fs; // the current test's fake disk
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');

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
const psi = (avg10) => `some avg10=${avg10.toFixed(2)} avg60=1.00 avg300=0.50 total=123456\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1234\n`;
const ample = { readMeminfo: () => meminfo(20), readMemoryPressure: () => psi(0) };

test('defaults: hold under 8 GB MemAvailable or memory PSI some avg10 over 10', () => {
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

test('memory PSI some avg10 over the threshold defers, naming value and threshold', linuxOnly, async (t) => {
  const h = harness(t, { ...ample, readMemoryPressure: () => psi(14.2) });
  h.letGo();
  const f = h.request('a1', h.projects[0]);
  const out = await h.broker.handle('a1', f);
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /PSI some avg10 14\.2 > 10/);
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
  const h = harness(t, { readMeminfo: () => meminfo(8), readMemoryPressure: () => psi(10) });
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
    readMemoryPressure: () => { throw new Error('ENOENT: /proc/pressure/memory'); }
  });
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.ok(h.logs.some((e) => /warn/i.test(String(e.kind)) && /mem/i.test(JSON.stringify(e))), JSON.stringify(h.logs));
});

test('unparseable /proc text is treated like a reader error, not as zero memory', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: () => 'garbage\n', readMemoryPressure: () => '' });
  h.letGo();
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'done');
});

test('one failing reader leaves the other signal in force', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: () => { throw new Error('boom'); }, readMemoryPressure: () => psi(30) });
  h.letGo();
  const out = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /PSI some avg10 30(\.0)? > 10/);
});

test('config thresholds are read at each request and override the defaults', linuxOnly, async (t) => {
  const cfg = { gb: 4, psi: 50 };
  const h = harness(t, {
    agentCooldownSec: () => 0,
    readMeminfo: () => meminfo(5.2), readMemoryPressure: () => psi(14.2),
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
  assert.match(third.reason, /PSI some avg10 14\.2 > 12/);
});

test('a threshold of 0 disables that signal', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: () => meminfo(0.5), readMemoryPressure: () => psi(99),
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
