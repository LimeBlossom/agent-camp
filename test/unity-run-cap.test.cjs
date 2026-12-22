'use strict';
// Unity runs on a fake child (no fork) and the broker's disk is a fake fs.

const test = require('node:test');
const assert = require('node:assert/strict');
let fs; // the current test's fake disk
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const {
  UnityBroker,
  listUnityProcesses,
  UNITY_MAX_CONCURRENT_DEFAULT,
  UNITY_AGENT_COOLDOWN_DEFAULT_SEC,
  UNITY_MACHINE_INSTANCE_LIMIT
} = loadTs('src/main/unityBroker.ts');

const FILE_STAMP_MS = Date.parse('2026-11-21T05:00:00Z');
const WAIT_RAN_CEILING_MS = 60_000;
const linuxOnly = { skip: process.platform !== 'linux' };

// Each test gets a fresh fake disk (installed under the broker and the asset mounts) and a root path on it.
function tmp(t, prefix) {
  fs = installFakeDisk(t, FILE_STAMP_MS);
  return '/fake/' + prefix;
}

// The stand-in Unity is a scripted fake child: a run stays "running" until the test lets it go.
function harness(t, deps = {}) {
  const home = tmp(t, 'md-unity-cap-');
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
    // Pinned so a loaded or low-memory test machine cannot defer a run the test expects to start.
    readMeminfo: () => 'MemAvailable:   67108864 kB\n',
    readMemoryPressure: () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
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
    // Spawning the stand-in Unity takes seconds on a loaded machine (full suite, load 30+); wait for
    // the marker itself, with a ceiling only to turn a real hang into a failure.
    const deadline = Date.now() + WAIT_RAN_CEILING_MS;
    while (ranCount() < k && Date.now() < deadline) await new Promise((r) => setImmediate(r));
    assert.equal(ranCount(), k, `${k} Unity runs started`);
  };
  const letGo = letGoAll;
  return { home, hive, projects, broker, notes, logs, clock, request, ranCount, waitRan, letGo };
}

test('defaults: 2 concurrent agent runs, 300 s per-agent cooldown, 3 Unity instances on the machine', () => {
  assert.equal(UNITY_MAX_CONCURRENT_DEFAULT, 2);
  assert.equal(UNITY_AGENT_COOLDOWN_DEFAULT_SEC, 300);
  assert.equal(UNITY_MACHINE_INSTANCE_LIMIT, 3);
});

test('a 3rd concurrent run is deferred, left in the queue, and runs once a slot frees', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0 });
  const p1 = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const p2 = h.broker.handle('a2', h.request('a2', h.projects[1]));
  const f3 = h.request('a3', h.projects[2]);
  const third = await h.broker.handle('a3', f3);
  assert.equal(third.status, 'deferred');
  assert.match(third.reason, /2 agent Unity runs are running \(cap 2\)/);
  assert.equal(fs.existsSync(f3), true, 'the deferred request stays queued, not failed');
  assert.equal(fs.existsSync(path.join(path.dirname(f3), '.failed', path.basename(f3))), false);
  h.letGo();
  await Promise.all([p1, p2]);
  const again = await h.broker.handle('a3', f3);
  assert.equal(again.status, 'done');
  assert.equal(again.result.ok, true, JSON.stringify(again.result));
});

test('the cap is read at each request, so a config change applies with no restart', linuxOnly, async (t) => {
  const cfg = { max: 1 };
  const h = harness(t, { agentCooldownSec: () => 0, maxConcurrent: () => cfg.max });
  const p1 = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const f2 = h.request('a2', h.projects[1]);
  const second = await h.broker.handle('a2', f2);
  assert.equal(second.status, 'deferred');
  assert.match(second.reason, /cap 1/);
  cfg.max = 2;
  const p2 = h.broker.handle('a2', f2);
  await h.waitRan(2);
  h.letGo();
  assert.equal((await p1).result.ok, true);
  assert.equal((await p2).result.ok, true);
});

test('Unity already running on the machine (the editor included) defers a run that would make 4', linuxOnly, async (t) => {
  const procs = { list: [{ pid: 100, projectPath: '/lime/WWR' }, { pid: 101, projectPath: '/other/agent/proj' }] };
  const h = harness(t, { agentCooldownSec: () => 0, unityProcesses: () => procs.list });
  const p1 = h.broker.handle('a1', h.request('a1', h.projects[0]));
  await h.waitRan(1);
  // The broker's own run shows up as a Unity process too; it must not count twice.
  procs.list = [...procs.list, { pid: 102, projectPath: h.projects[0] }];
  const f2 = h.request('a2', h.projects[1]);
  const second = await h.broker.handle('a2', f2);
  assert.equal(second.status, 'deferred');
  assert.match(second.reason, /3 Unity instances are already running on this machine \(limit 3\)/);
  assert.equal(fs.existsSync(f2), true, 'deferred, not rejected');
  h.letGo();
  await p1;
});

test('with one outside Unity the machine limit still allows both agent slots', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0, unityProcesses: () => [{ pid: 100, projectPath: '/lime/WWR' }] });
  const p1 = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const p2 = h.broker.handle('a2', h.request('a2', h.projects[1]));
  await h.waitRan(2);
  h.letGo();
  assert.equal((await p1).result.ok, true);
  assert.equal((await p2).result.ok, true);
});

test('a second request from the same agent inside the cooldown defers, naming the time left', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  const first = await h.broker.handle('a1', h.request('a1', h.projects[0]));
  assert.equal(first.result.ok, true);
  h.clock.now += 100_000;
  const f2 = h.request('a1', h.projects[1]);
  h.request('a3', h.projects[3]); // another agent is waiting, so the cooldown holds
  const second = await h.broker.handle('a1', f2);
  assert.equal(second.status, 'deferred');
  assert.match(second.reason, /cooldown/);
  assert.match(second.reason, /200 ?s/, 'names the seconds left');
  assert.equal(fs.existsSync(f2), true);
  const other = await h.broker.handle('a2', h.request('a2', h.projects[2]));
  assert.equal(other.result.ok, true, 'the cooldown is per agent');
  h.clock.now += 201_000;
  const third = await h.broker.handle('a1', f2);
  assert.equal(third.status, 'done');
  assert.equal(third.result.ok, true);
});

test('the cooldown is skipped when nobody else is waiting and a slot is free', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  h.clock.now += 10_000;
  const second = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(second.status, 'done');
  assert.equal(second.result.ok, true);
});

test('a queued preflight request keeps the cooldown; a claimed one does not', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  h.clock.now += 10_000;
  const pre = path.join(h.hive, 'unity-preflight', 'requests');
  fs.mkdirSync(path.join(pre, '.running'), { recursive: true });
  fs.writeFileSync(path.join(pre, '.running', 'r1.json'), '{}');
  fs.writeFileSync(path.join(pre, 'r2.json'), '{}');
  const held = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(held.status, 'deferred');
  assert.match(held.reason, /cooldown/);
  fs.rmSync(path.join(pre, 'r2.json'));
  const ok = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(ok.result.ok, true);
});

test('malformed or non-file request entries do not count as waiting', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  h.clock.now += 10_000;
  const pre = path.join(h.hive, 'unity-preflight', 'requests');
  fs.mkdirSync(path.join(pre, 'dir.json'), { recursive: true });
  fs.writeFileSync(path.join(pre, 'bad.json'), '{not json');
  fs.writeFileSync(path.join(pre, 'arr.json'), '[]');
  const reqDir = path.join(h.hive, 'agents', 'a2', 'unity-requests');
  fs.mkdirSync(reqDir, { recursive: true });
  fs.writeFileSync(path.join(reqDir, 'bad.json'), '');
  const ok = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(ok.result.ok, true);
});

test('a valid request queued over an hour still counts as waiting', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  h.clock.now += 10_000;
  const reqDir = path.join(h.hive, 'agents', 'a2', 'unity-requests');
  fs.mkdirSync(reqDir, { recursive: true });
  const old = path.join(reqDir, 'old.json');
  fs.writeFileSync(old, '{}');
  const past = (h.clock.now - 2 * 60 * 60 * 1000) / 1000; // seconds, as the fake disk takes them
  fs.utimesSync(old, past, past);
  const r = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(r.status, 'deferred');
});

test('another agent whose only request is claimed into .running/ is not waiting, so the cooldown is skipped', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  const running = path.join(h.hive, 'agents', 'a2', 'unity-requests', '.running');
  fs.mkdirSync(running, { recursive: true });
  fs.writeFileSync(path.join(running, 'r99.json'), JSON.stringify({ project: h.projects[2], args: ['-quit'] }));
  h.clock.now += 10_000;
  const second = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(second.status, 'done');
  assert.equal(second.result.ok, true);
});

test('a missing or empty unity-requests dir on other agents does not throw or hold the cooldown', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  fs.rmSync(path.join(h.hive, 'agents', 'a2', 'unity-requests'), { recursive: true });
  fs.rmSync(path.join(h.hive, 'agents', 'a3'), { recursive: true });
  fs.writeFileSync(path.join(h.hive, 'agents', 'stray-file'), '');
  h.clock.now += 10_000;
  const second = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(second.status, 'done');
  assert.equal(second.result.ok, true);
});

test('another agent with a queued request keeps the cooldown even if it also has a run in .running/', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  fs.mkdirSync(path.join(h.hive, 'agents', 'a2', 'unity-requests', '.running'), { recursive: true });
  h.request('a2', h.projects[2]);
  h.clock.now += 10_000;
  const second = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(second.status, 'deferred');
  assert.match(second.reason, /cooldown/);
});

test('the cooldown is kept when memory is short, even with nobody waiting', linuxOnly, async (t) => {
  let low = false;
  const h = harness(t, { readMeminfo: () => (low ? 'MemAvailable:   1048576 kB\n' : 'MemAvailable:   67108864 kB\n') });
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  h.clock.now += 10_000;
  low = true;
  const second = await h.broker.handle('a1', h.request('a1', h.projects[1]));
  assert.equal(second.status, 'deferred');
  assert.match(second.reason, /cooldown/);
});

test('an unreadable agents dir does not hold the cooldown (fails open)', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[0]))).result.ok, true);
  h.clock.now += 10_000;
  const f2 = h.request('a1', h.projects[1]);
  h.request('a3', h.projects[3]);
  for (const a of ['a2', 'a3', 'a4']) {
    const dir = path.join(h.hive, 'agents', a, 'unity-requests');
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, 'not a dir');
  }
  const second = await h.broker.handle('a1', f2);
  assert.equal(second.status, 'done');
});

test('a deferred request tells its agent once, not on every tick', linuxOnly, async (t) => {
  const h = harness(t);
  h.letGo();
  await h.broker.handle('a1', h.request('a1', h.projects[0]));
  const before = h.notes.length;
  h.request('a3', h.projects[3]);
  const f2 = h.request('a1', h.projects[1]);
  await h.broker.handle('a1', f2);
  await h.broker.handle('a1', f2);
  await h.broker.handle('a1', f2);
  const deferNotes = h.notes.slice(before);
  assert.equal(deferNotes.length, 1, JSON.stringify(deferNotes));
  assert.equal(deferNotes[0].id, 'a1');
  assert.match(deferNotes[0].body, /cooldown/);
  assert.match(deferNotes[0].body, /queued|waits|wait/i);
});

test('the unity hold still fails a request outright, even when the cap would defer it', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0 });
  const p1 = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const p2 = h.broker.handle('a2', h.request('a2', h.projects[1]));
  fs.writeFileSync(path.join(h.hive, 'unity-hold.json'), JSON.stringify({ reason: 'review', since: '2026-11-21T05:00:00Z' }));
  const held = await h.broker.handle('a3', h.request('a3', h.projects[2]));
  assert.equal(held.status, 'done');
  assert.equal(held.result.reason, 'unity-hold: review');
  h.letGo();
  await Promise.all([p1, p2]);
});

test('Unity asset import workers are not counted as editors', (t) => {
  const proc = tmp(t, 'md-unity-proc-cap-');
  const fake = (pid, comm, argv) => {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.writeFileSync(path.join(proc, String(pid), 'comm'), comm + '\n');
    fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0');
  };
  fake(20, 'Unity', ['/opt/Unity', '-projectPath', '/p']);
  fake(21, 'Unity', ['/opt/Unity', '-batchMode', '-projectPath', '/p', '-name', 'AssetImportWorker0']);
  assert.deepEqual(listUnityProcesses(proc).map((p) => p.pid), [20]);
});

test('PROTOCOL.md tells workers to batch tests into one Unity run and not rerun a passing one', () => {
  const src = hiveSource();
  const start = src.indexOf('const PROTOCOL_MD = `');
  const proto = src.slice(start, start + src.slice(start).search(/[^\\]`;/));
  assert.match(proto, /## Unity runs/);
  assert.match(proto, /one run/i);
  assert.match(proto, /passing/i);
});

test('unityMaxConcurrent and unityAgentCooldownSec reach the broker from the live config', () => {
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  const deps = unityBrokerConfigDeps(() => ({ unityMaxConcurrent: 3, unityAgentCooldownSec: 120 }));
  assert.equal(deps.maxConcurrent(), 3);
  assert.equal(deps.agentCooldownSec(), 120);
});

// Two queued requests had their whole projects re-scanned on every 1.5 s tick, which blocked the hive process, and
// with it every agent terminal's keystrokes, 22% of the time (stall rows, 2026-12-21).
const QUEUED_TICKS = 20;

test('a request waiting for a slot is never scanned', linuxOnly, async (t) => {
  const scans = [];
  const h = harness(t, { maxConcurrent: () => 0, gitignoredAssets: (p) => { scans.push(p); return null; } });
  const queued = h.request('a1', h.projects[0]);
  const preflight = path.join(h.hive, 'unity-preflight', 'requests', 'p1.json');
  fs.mkdirSync(path.dirname(preflight), { recursive: true });
  fs.writeFileSync(preflight, JSON.stringify({ project: h.projects[1], args: ['-quit'] }));
  for (let i = 0; i < QUEUED_TICKS; i++) await h.broker.tick();
  assert.equal(fs.existsSync(queued) && fs.existsSync(preflight), true, 'both requests stay queued');
  assert.deepEqual(scans, []);
});

test('a request waiting on another run\'s asset source is scanned once, then runs when that run ends', linuxOnly, async (t) => {
  const scans = [];
  const h = harness(t, { agentCooldownSec: () => 0, gitignoredAssets: (p) => { scans.push(p); return p === h.projects[1] ? { source: h.projects[0], folders: ['Assets/Pack'] } : null; } });
  fs.mkdirSync(path.join(h.projects[0], 'Assets', 'Pack'), { recursive: true });
  fs.writeFileSync(path.join(h.projects[0], 'Assets', 'Pack', 'a.png'), 'png');
  const first = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const f2 = h.request('a2', h.projects[1]);
  scans.length = 0;
  for (let i = 0; i < QUEUED_TICKS; i++) {
    const r = await h.broker.handle('a2', f2);
    assert.equal(r.status, 'deferred');
    assert.match(r.reason, /gitignored asset source|holds/);
  }
  assert.deepEqual(scans, [h.projects[1]], 'one scan found the wait; later ticks only re-ask it');
  h.letGo();
  await first;
  const again = await h.broker.handle('a2', f2);
  assert.equal(again.status, 'done', JSON.stringify(again));
});
