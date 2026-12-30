'use strict';
// Unity runs on a fake child (no fork) and the broker's disk is a fake fs.

const test = require('node:test');
const assert = require('node:assert/strict');
let fs; // the current test's fake disk
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { NO_CGROUPS } = require('../test-support/unity-broker-mem.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');
const { statedLimits } = require('../test-support/unity-stated-limits.cjs');

const {
  UnityBroker,
  unityPromptText,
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
    cgroupIo: NO_CGROUPS,
    ...deps
  });
  let n = 0;
  const request = (agent, project, body = { args: ['-quit'] }) => {
    const f = path.join(hive, 'agents', agent, 'unity-requests', `r${++n}.json`);
    fs.writeFileSync(f, JSON.stringify({ project, ...body }));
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

test('defaults: 3 concurrent agent runs, 300 s per-agent cooldown, 3 Unity instances on the machine', () => {
  assert.equal(UNITY_MAX_CONCURRENT_DEFAULT, 3);
  assert.equal(UNITY_AGENT_COOLDOWN_DEFAULT_SEC, 300);
  assert.equal(UNITY_MACHINE_INSTANCE_LIMIT, 3);
});

test('three agent runs start by default; a 4th is deferred, left in the queue, and runs once a slot frees', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0 });
  const p1 = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const p2 = h.broker.handle('a2', h.request('a2', h.projects[1]));
  const p3 = h.broker.handle('a3', h.request('a3', h.projects[2]));
  await h.waitRan(3);
  const f4 = h.request('a4', h.projects[3]);
  const fourth = await h.broker.handle('a4', f4);
  assert.equal(fourth.status, 'deferred');
  assert.match(fourth.reason, /3 agent Unity runs are running \(cap 3\)/);
  assert.equal(fs.existsSync(f4), true, 'the deferred request stays queued, not failed');
  assert.equal(fs.existsSync(path.join(path.dirname(f4), '.failed', path.basename(f4))), false);
  h.letGo();
  await Promise.all([p1, p2, p3]);
  const again = await h.broker.handle('a4', f4);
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

test('a script named Unity, as Camp\'s own tests start, is not counted', (t) => {
  const proc = tmp(t, 'md-unity-proc-fake-');
  const bins = '/fake/bins';
  fs.mkdirSync(bins, { recursive: true });
  const add = (pid, exe) => {
    fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(proc, String(pid), 'comm'), 'Unity\n');
    fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), '/x/Unity\0-projectPath\0/p\0');
    fs.writeFileSync(path.join(bins, exe), '');
    fs.symlinkSync(path.join(bins, exe), path.join(proc, String(pid), 'exe'));
  };
  add(40, 'bash');
  add(41, 'Unity');
  assert.deepEqual(listUnityProcesses(proc).map((p) => p.pid), [41]);
});

test('an exiting Unity process with no arguments left is not counted', (t) => {
  const proc = tmp(t, 'md-unity-proc-exit-');
  fs.mkdirSync(path.join(proc, '30'));
  fs.writeFileSync(path.join(proc, '30', 'comm'), 'Unity\n');
  fs.writeFileSync(path.join(proc, '30', 'cmdline'), '');
  assert.deepEqual(listUnityProcesses(proc), []);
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

test('a request waiting for a slot is measured once, not on every tick', linuxOnly, async (t) => {
  const scans = [];
  const h = harness(t, { maxConcurrent: () => 0, gitignoredAssets: (p) => { scans.push(p); return null; } });
  const queued = h.request('a1', h.projects[0]);
  const preflight = path.join(h.hive, 'unity-preflight', 'requests', 'p1.json');
  fs.mkdirSync(path.dirname(preflight), { recursive: true });
  fs.writeFileSync(preflight, JSON.stringify({ project: h.projects[1], args: ['-quit'] }));
  for (let i = 0; i < QUEUED_TICKS; i++) await h.broker.tick();
  assert.equal(fs.existsSync(queued) && fs.existsSync(preflight), true, 'both requests stay queued');
  assert.deepEqual(scans.sort(), [h.projects[0], h.projects[1]].sort(), 'one walk each finds a checkout too thin to mount');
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

/** The outcome of a request that answers at once, or 'started' for one now running a Unity. */
const atOnce = (p) => Promise.race([p, new Promise((r) => setImmediate(() => r({ status: 'started' })))]);

// The four bake/build overlaps that hard-locked the machine on 12-20 were these methods, on different projects.
const BAKE = { executeMethod: 'GravityTactics.Editor.MapBakeTool.BakeMapsFromEnv', args: ['-quit'] };
const BUILD = { executeMethod: 'BuildScripts.BuildWebGLRelease', args: ['-quit', '-buildTarget', 'WebGL'] };

test('one heavy run at a time: a player build waits for a lightmap bake on another project, a light run does not', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0 });
  const bake = h.broker.handle('a1', h.request('a1', h.projects[0], BAKE));
  const f2 = h.request('a2', h.projects[1], BUILD);
  const build = await atOnce(h.broker.handle('a2', f2));
  assert.equal(build.status, 'deferred');
  assert.match(build.reason, /heavy run a1\/r1 \(GravityTactics\.Editor\.MapBakeTool\.BakeMapsFromEnv\) is running/);
  assert.equal(fs.existsSync(f2), true, 'the deferred build stays queued');
  const light = h.broker.handle('a3', h.request('a3', h.projects[2], { executeMethod: 'WorkshopSceneBuilder.Build' }));
  await h.waitRan(2);
  h.letGo();
  await Promise.all([bake, light]);
  assert.equal((await h.broker.handle('a2', f2)).status, 'done');
});

test('the merge gate\'s heavy request waits for a heavy run too', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0 });
  const bake = h.broker.handle('a1', h.request('a1', h.projects[0], BAKE));
  const dir = path.join(h.hive, 'unity-preflight', 'requests');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'gate.json');
  fs.writeFileSync(f, JSON.stringify({ project: h.projects[1], ...BUILD }));
  const gate = await atOnce(h.broker.handlePreflight(f));
  assert.equal(gate.status, 'deferred');
  assert.match(gate.reason, /heavy run a1\/r1/);
  h.letGo();
  await bake;
});

test('a heavy Unity the broker did not start holds a heavy request back, not a light one', linuxOnly, async (t) => {
  const argv = ['/U', '-batchmode', '-projectPath', '/elsewhere', '-executeMethod', 'BuildScripts.BuildLinuxTest'];
  const h = harness(t, { agentCooldownSec: () => 0, unityProcesses: () => [{ pid: 77, projectPath: '/elsewhere', argv }] });
  const heavy = await atOnce(h.broker.handle('a1', h.request('a1', h.projects[0], BAKE)));
  assert.equal(heavy.status, 'deferred');
  assert.match(heavy.reason, /heavy run Unity process 77 outside the broker \(BuildScripts\.BuildLinuxTest\) is running/);
  const light = h.broker.handle('a2', h.request('a2', h.projects[1]));
  h.letGo();
  assert.equal((await light).status, 'done');
});

test('listUnityProcesses keeps the argv of a process that runs a method, so a foreign build can be told apart', (t) => {
  const root = tmp(t, 'md-unity-proc-');
  const add = (pid, args) => {
    fs.mkdirSync(path.join(root, pid), { recursive: true });
    fs.writeFileSync(path.join(root, pid, 'comm'), 'Unity\n');
    fs.writeFileSync(path.join(root, pid, 'cmdline'), args.join('\0'));
  };
  add('11', ['/U', '-projectPath', '/p', '-executeMethod', 'BuildScripts.BuildWebGLTest']);
  add('12', ['/U', '-projectPath', '/q']);
  const found = listUnityProcesses(root);
  assert.equal(found.find((p) => p.pid === 11).argv.includes('BuildScripts.BuildWebGLTest'), true);
  assert.equal('argv' in found.find((p) => p.pid === 12), false);
});

test('a heavy run adopted after a Camp restart still holds the next heavy one back', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0 });
  const resultsDir = path.join(h.home, 'adopted-results');
  const running = path.join(h.hive, 'agents', 'a1', 'unity-requests', '.running');
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(running, { recursive: true });
  fs.writeFileSync(path.join(running, 'old.json'), JSON.stringify({ project: h.projects[0], ...BAKE }));
  fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({ startedMs: h.clock.now, timeoutSec: 3600, project: h.projects[0] }));
  assert.equal(h.broker.adopt(h.hive, { agentId: 'a1', reqId: 'old', resultsDir, pid: 1, pgid: 1 }), true);
  const build = await atOnce(h.broker.handle('a2', h.request('a2', h.projects[1], BUILD)));
  assert.equal(build.status, 'deferred');
  assert.match(build.reason, /heavy run a1\/old/);
});

const deferRows = (h) => h.logs.filter((e) => e.kind === 'unity-defer');

test('a deferred request writes one unity-defer row, and another only when the reason changes', linuxOnly, async (t) => {
  let cap = 1;
  const h = harness(t, { agentCooldownSec: () => 0, maxConcurrent: () => cap });
  const running = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const f = h.request('a2', h.projects[1]);
  await h.broker.handle('a2', f);
  await h.broker.handle('a2', f);
  assert.deepEqual(deferRows(h), [{ kind: 'unity-defer', reqId: 'r2', agentId: 'a2', reason: '1 agent Unity runs are running (cap 1); this one starts when a slot frees' }]);
  cap = 0;
  await h.broker.handle('a2', f);
  assert.equal(deferRows(h).length, 2);
  assert.match(deferRows(h)[1].reason, /cap 0/);
  h.letGo();
  await running;
});

test('a changing count of live instances does not write a new row each tick', linuxOnly, async (t) => {
  let seen = 3;
  const h = harness(t, { agentCooldownSec: () => 0, unityProcesses: () => Array.from({ length: seen }, (_, i) => ({ pid: 900 + i, projectPath: `/other/${i}` })) });
  const f = h.request('a1', h.projects[0]);
  for (seen of [3, 5, 4]) assert.equal((await h.broker.handle('a1', f)).status, 'deferred');
  assert.equal(deferRows(h).length, 1);
});

test('seconds counting down in a cooldown reason do not write a new row each tick', linuxOnly, async (t) => {
  const h = harness(t);
  const running = h.broker.handle('a1', h.request('a1', h.projects[0]));
  h.request('a2', h.projects[2]); // another agent waits, so the cooldown holds
  const f = h.request('a1', h.projects[1]);
  await h.broker.handle('a1', f);
  h.clock.now += 5000;
  await h.broker.handle('a1', f);
  assert.equal(deferRows(h).length, 1);
  assert.match(deferRows(h)[0].reason, /^cooldown: /);
  h.letGo();
  await running;
});

test('a deferred merge-gate request is logged as the gate', linuxOnly, async (t) => {
  let limit = 3;
  const h = harness(t, { unityProcesses: () => Array.from({ length: limit === 0 ? 3 : 0 }, (_, i) => ({ pid: i + 1 })) });
  const queue = path.join(h.hive, 'unity-preflight', 'requests');
  fs.mkdirSync(queue, { recursive: true });
  const f = path.join(queue, 'gate1.json');
  fs.writeFileSync(f, JSON.stringify({ project: h.projects[0], args: ['-quit'] }));
  const running = h.broker.handle('a1', h.request('a1', h.projects[1]));
  limit = 0;
  const out = await h.broker.handlePreflight(f);
  assert.equal(out.status, 'deferred', JSON.stringify(out));
  const row = deferRows(h).find((e) => e.reqId === 'gate1');
  assert.deepEqual([row.gate, row.agentId], ['unity-preflight', undefined]);
  h.letGo();
  await running;
});

const gateRequest = (h, name) => {
  const f = path.join(h.hive, 'unity-preflight', 'requests', name + '.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ project: h.projects[0], args: ['-quit'] }));
  return f;
};

test('the slot a gate run frees is kept for the gate\'s next request, then given up', linuxOnly, async (t) => {
  const { UNITY_GATE_HOLD_DEFAULT_SEC } = loadTs('src/main/unityGateHold.ts');
  const h = harness(t, { agentCooldownSec: () => 0, maxConcurrent: () => 1 });
  h.letGo();
  assert.equal((await h.broker.handlePreflight(gateRequest(h, 'g1'))).result.ok, true);
  const waiting = h.request('a1', h.projects[1]);
  const held = await h.broker.handle('a1', waiting);
  assert.equal(held.status, 'deferred', JSON.stringify(held));
  assert.match(held.reason, /kept for the merge gate's next run/);
  assert.equal((await h.broker.handlePreflight(gateRequest(h, 'g2'))).result.ok, true, 'the gate takes the kept slot');
  h.clock.now += UNITY_GATE_HOLD_DEFAULT_SEC * 1000 - 1;
  assert.equal((await h.broker.handle('a1', waiting)).status, 'deferred', 'still inside the hold');
  h.clock.now += 1;
  assert.equal((await h.broker.handle('a1', waiting)).result.ok, true, 'the hold ended with no gate request');
});

test('with two slots the hold keeps one and agents may fill the other', linuxOnly, async (t) => {
  const h = harness(t, { agentCooldownSec: () => 0 });
  h.letGo();
  assert.equal((await h.broker.handlePreflight(gateRequest(h, 'g1'))).result.ok, true);
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[1]))).result.ok, true);
});

test('unityGateHoldSec 0 turns the hold off and a bad value means the default', linuxOnly, async (t) => {
  const cfg = { sec: 0 };
  const h = harness(t, { agentCooldownSec: () => 0, maxConcurrent: () => 1, gateHoldSec: () => cfg.sec });
  h.letGo();
  assert.equal((await h.broker.handlePreflight(gateRequest(h, 'g1'))).result.ok, true);
  assert.equal((await h.broker.handle('a1', h.request('a1', h.projects[1]))).result.ok, true, 'no hold at 0');
  for (const bad of [-5, 1.5, 'x', null]) {
    cfg.sec = bad;
    assert.equal((await h.broker.handlePreflight(gateRequest(h, 'g' + String(bad)))).result.ok, true);
    assert.equal((await h.broker.handle('a2', h.request('a2', h.projects[2]))).status, 'deferred', String(bad));
    cfg.sec = 0;
    assert.equal((await h.broker.handlePreflight(gateRequest(h, 'r' + String(bad)))).result.ok, true);
  }
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  assert.equal(unityBrokerConfigDeps(() => ({ unityGateHoldSec: 45 })).gateHoldSec(), 45);
});

test('UNITY_LIMITS_CLAIM: the prompt states the run cap, the editor slot and the start spacing the broker applies', linuxOnly, async (t) => {
  const { UNITY_LIMITS_CLAIM } = loadTs('src/main/unityBrokerConfig.ts');
  assert.equal(UNITY_LIMITS_CLAIM, "max 3 at once (2 if Lime's editor is open), 1/agent/5 min if others wait");
  const h = harness(t, { unityProcesses: () => [{ pid: 100, projectPath: '/lime/WWR' }] });
  const p1 = h.broker.handle('a1', h.request('a1', h.projects[0]));
  const p2 = h.broker.handle('a2', h.request('a2', h.projects[1]));
  await h.waitRan(2);
  const f3 = h.request('a3', h.projects[2]);
  assert.equal((await h.broker.handle('a3', f3)).status, 'deferred', 'the editor takes the third slot');
  h.letGo();
  await Promise.all([p1, p2]);
  const again = h.request('a1', h.projects[0]);
  assert.match((await h.broker.handle('a1', again)).reason, /cooldown/, 'a3 waits, so a1 is spaced');
  h.clock.now += 300_000;
  assert.equal((await h.broker.handle('a1', again)).status, 'done', 'five minutes later it runs');
});

test('a changed run cap and start spacing are the ones the prompt states and the broker applies', linuxOnly, async (t) => {
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  const tuning = unityBrokerConfigDeps(() => ({ unityMaxConcurrent: 2, unityAgentCooldownSec: 60 }));
  const stated = statedLimits(unityPromptText('/requests', '/results', null, tuning));
  assert.equal(stated.text, 'max 2 at once, 1/agent/1 min if others wait');

  const h = harness(t, { maxConcurrent: tuning.maxConcurrent, agentCooldownSec: tuning.agentCooldownSec });
  const agents = ['a1', 'a2', 'a3'];
  const runs = [];
  for (let i = 0; i < stated.cap; i++) runs.push(h.broker.handle(agents[i], h.request(agents[i], h.projects[i])));
  await h.waitRan(stated.cap);
  const over = await h.broker.handle('a3', h.request('a3', h.projects[2]));
  assert.equal(over.status, 'deferred', 'one more than the stated cap waits');
  h.letGo();
  await Promise.all(runs);
  const again = h.request('a1', h.projects[0]);
  h.clock.now += (stated.cooldownSec - 1) * 1000;
  assert.match((await h.broker.handle('a1', again)).reason, /cooldown/, 'a second short of the stated spacing');
  h.clock.now += 1000;
  assert.equal((await h.broker.handle('a1', again)).status, 'done', 'at the stated spacing it runs');
});
