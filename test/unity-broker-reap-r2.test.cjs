'use strict';
// Stays real-process because the reap kills real process groups and reads their /proc identity; a fake process table would only restate the code.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

// Round 2 of the orphan reaper (60d2a2e83 findings 1, 3, 4, 5): kills are scoped to this hive and to
// runs no live Camp owns, the stall kill is covered at broker level, and the stall window is configurable
// and counts Library or console growth as progress.

const test = require('node:test');
const { describe, it } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { spawnHeldShell } = require('../test-support/held-child.cjs');

const { UnityBroker, stallMinutesFor, UNITY_STALL_MINUTES_DEFAULT } = loadTs('src/main/unityBroker.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
const LINUX = { skip: process.platform !== 'linux' };

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A killed child stays signalable until this loop reaps it, and a starved loop is slow to: poll to a wall-clock
// deadline, not a fixed count of 20 ms sleeps (card 1924: 100 sleeps ran out under load).
const waitDead = async (pid, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end && alive(pid);) await new Promise((r) => setTimeout(r, 20)); return !alive(pid); };
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

function orphanRig(t, { agentKnown = true, resultsUnderOtherRoot = false } = {}) {
  const root = tmp('unity-reap2-');
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const agentDir = path.join(hive, 'agents', 'w1');
  const scratch = path.join(root, resultsUnderOtherRoot ? 'other-camp-scratch' : 'scratch');
  const resultsDir = path.join(scratch, 'w1', 'unity-results', 'req-1');
  fs.mkdirSync(path.join(agentDir, 'unity-requests', '.running'), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  const mail = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => (agentKnown ? { unity: true, cwd: root, extraDirs: [] } : null),
    notify: (id, subject, body) => mail.push({ id, subject, body }),
    log: (e) => logs.push(e),
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => []
  }));
  const spawnGroup = (args) => {
    const child = spawnHeldShell(['fake-unity', ...args], { detached: true });
    child.unref();
    t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
    return child.pid;
  };
  const fakeUnity = () => spawnGroup(['-logFile', path.join(resultsDir, 'unity.log')]);
  return { root, hive, agentDir, resultsDir, mail, logs, broker, fakeUnity, spawnGroup };
}

test('a run owned by another live Camp instance is left alone', LINUX, async (t) => {
  const r = orphanRig(t);
  const owner = r.spawnGroup([]);
  fs.writeFileSync(path.join(r.resultsDir, 'owner.json'), JSON.stringify({ pid: owner }));
  const pid = r.fakeUnity();
  await r.broker.tick();
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(alive(pid), true, 'the other instance\'s healthy run survived this tick');
  assert.equal(fs.existsSync(path.join(r.resultsDir, 'result.json')), false);
  assert.equal(r.mail.length, 0);
  assert.ok(!r.logs.some((e) => e.kind === 'unity-orphan-reaped'));
});

test('a run whose recorded owner is dead is reaped', LINUX, async (t) => {
  const r = orphanRig(t);
  const dead = r.spawnGroup([]);
  process.kill(-dead, 'SIGKILL');
  assert.equal(await waitDead(dead), true);
  fs.writeFileSync(path.join(r.resultsDir, 'owner.json'), JSON.stringify({ pid: dead }));
  const pid = r.fakeUnity();
  await r.broker.tick();
  assert.equal(await waitDead(pid), true);
  assert.equal(r.mail.filter((m) => /req-1/.test(m.subject)).length, 1);
});

test('a process whose logFile is outside this hive\'s results roots is not killed', LINUX, async (t) => {
  const r = orphanRig(t, { resultsUnderOtherRoot: true });
  const pid = r.fakeUnity();
  await r.broker.tick();
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(alive(pid), true);
  assert.equal(r.mail.length, 0);
});

test('an orphan for an agent this hive does not have is neither killed nor reported', LINUX, async (t) => {
  const r = orphanRig(t, { agentKnown: false });
  fs.rmSync(r.agentDir, { recursive: true, force: true });
  const pid = r.fakeUnity();
  await r.broker.tick();
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(alive(pid), true, 'ownership is decided before any kill');
  assert.equal(r.mail.length, 0);
});

function runRig(t, unityScript, extra = {}) {
  const home = tmp('md-reap2-e2e-');
  t.after(() => rmTree(home));
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const proj = path.join(ws, 'Game');
  fs.mkdirSync(path.join(proj, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const queue = path.join(hive, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, unityScript, { mode: 0o755 });
  const notes = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: () => {},
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    ...extra
  }));
  const run = async (name, body = {}) => {
    const f = path.join(queue, name + '.json');
    fs.writeFileSync(f, JSON.stringify({ project: proj, args: ['-quit'], ...body }));
    const out = await broker.handle('a1', f);
    return { out, resDir: path.join(hive, 'agents', 'a1', 'unity-results', name) };
  };
  return { run, proj, notes };
}

test('a started run records its owner (this process) in its results folder', LINUX, async (t) => {
  const h = runRig(t, '#!/bin/sh\necho ok > "$6"\nexit 0\n');
  const { resDir } = await h.run('own1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(resDir, 'owner.json'), 'utf8')).pid, process.pid);
});

test('broker stall kill: a silent run is killed as "stalled:", ok:false, not blamed on the agent, interval cleared', LINUX, async (t) => {
  let checks = 0;
  const h = runRig(t, '#!/bin/sh\n: > "$6"\nsleep 30\n', { stallMinutes: () => 0.002, stallCheckMs: () => { checks++; return 20; } });
  const { out, resDir } = await h.run('stall1');
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /^stalled: no progress \(unity\.log, console\.log, results folder or Library\) for 0\.002 minutes/);
  assert.doesNotMatch(out.result.reason, /no log output/, 'Library and console output count as progress, so the reason must not say otherwise');
  assert.match(out.result.reason, /^(timed out|stalled|could not start|bwrap failed)/, 'the reason keeps the not-our-kill prefix');
  const saved = JSON.parse(fs.readFileSync(path.join(resDir, 'result.json'), 'utf8'));
  assert.equal(saved.ok, false);
  const before = process._getActiveHandles().length;
  await new Promise((res) => setTimeout(res, 150));
  assert.ok(process._getActiveHandles().length <= before, 'no interval left running after settle');
  assert.equal(checks, 1, 'stallCheckMs was read once, when the interval was created');
});

// Card 3939: the stall check compares a clock with file mtimes. These tests drive the clock (deps.stallNow) instead of
// racing the wall clock: it reads 0 (nothing can be stale) until the script says it has started, then jumps two hours
// past the run's start. From then on the run is stalled unless something it wrote carries an mtime at that moment, which
// the script stamps with `touch -d`. No outcome depends on how fast the script or the scheduler runs.
const STALL_MIN = 60;
function frozenStallRig(t, body) {
  const future = Math.floor(Date.now() / 1000) + 2 * 60 * 60;
  const ready = path.join(tmp('md-reap2-ready-'), 'ready');
  t.after(() => rmTree(path.dirname(ready)));
  // $6 is the unity.log path, so its folder is the run's results folder; $4 is the project.
  const script = `#!/bin/sh\n: > "$6"\nR="$(dirname "$6")"\n${body.replace(/FUTURE/g, String(future))}\n: > "${ready}"\nsleep 1.5\nexit 0\n`;
  return runRig(t, script, { stallMinutes: () => STALL_MIN, stallCheckMs: () => 20, stallNow: () => (fs.existsSync(ready) ? future * 1000 : 0) });
}

describe('Stall progress is judged on an injected clock', { concurrency: true }, () => {
  it('Library growth with a silent log counts as progress', LINUX, async (t) => {
    const h = frozenStallRig(t, 'mkdir -p "$4/Library/Artifacts/00"; echo 1 > "$4/Library/Artifacts/00/f1"; touch -d @FUTURE "$4/Library/Artifacts/00/f1" "$4/Library/Artifacts/00" "$4/Library/Artifacts" "$4/Library"');
    const { out } = await h.run('imp1');
    assert.equal(out.result.ok, true, JSON.stringify(out.result));
  });

  it('console output with a silent unity.log counts as progress', LINUX, async (t) => {
    const h = frozenStallRig(t, 'touch -d @FUTURE "$R/console.log"');
    const { out } = await h.run('con1');
    assert.equal(out.result.ok, true, JSON.stringify(out.result));
  });

  it('with no progress at the clock the run is stalled (the other two prove something)', LINUX, async (t) => {
    const h = frozenStallRig(t, ':');
    const { out } = await h.run('none1');
    assert.equal(out.result.ok, false, JSON.stringify(out.result));
    assert.match(out.result.reason, /^stalled: no progress \(unity\.log, console\.log, results folder or Library\) for 60 minutes/);
  });
});

test('stall minutes: configured value wins; -runTests runs get a longer default than other runs', () => {
  assert.equal(stallMinutesFor(7, false), 7);
  assert.equal(stallMinutesFor(7, true), 7);
  assert.equal(stallMinutesFor(0, true), 0, '0 disables');
  assert.equal(stallMinutesFor(undefined, false), UNITY_STALL_MINUTES_DEFAULT);
  assert.ok(stallMinutesFor(undefined, true) > UNITY_STALL_MINUTES_DEFAULT);
});

test('the broker reads its tuning knobs from the live config on every call, not a snapshot taken at start', () => {
  let cfg = { unityEditorRoot: '/ed', unityMaxConcurrent: 2, unityMinMemAvailableGb: 4, unityMaxMemPressureAvg10: 30, unityStallMinutes: 7, unityAgentCooldownSec: 60 };
  const deps = unityBrokerConfigDeps(() => cfg);
  assert.equal(deps.editorRoot(), '/ed');
  assert.equal(deps.maxConcurrent(), 2);
  assert.equal(deps.minMemAvailableGb(), 4);
  assert.equal(deps.maxMemPressureAvg10(), 30);
  assert.equal(deps.stallMinutes(), 7);
  assert.equal(deps.agentCooldownSec(), 60);
  cfg = { ...cfg, unityStallMinutes: 9 };
  assert.equal(deps.stallMinutes(), 9, 'a changed setting reaches the broker without a restart');
});
