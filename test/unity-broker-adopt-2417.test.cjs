'use strict';
// Stays real-process because adoption keys on a live process group's /proc identity and a Camp pid that really died, which only a real child gives.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

// Card task-20261208164242-2417 (restart stage 1a), step 3: Unity runs do not hold a Camp restart.
// A run outlives the restart (no bwrap --die-with-parent) and the next broker adopts it at boot from
// the owner.json it already writes, instead of reaping it: it keeps the slot, keeps its timeout, and
// its requester gets the real result when Unity exits.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { spawnHeldShell } = require('../test-support/held-child.cjs');

const { UnityBroker, writeRunOwner, bwrapArgv, unityUserDirs } = loadTs('src/main/unityBroker.ts');

const EXIT_TAIL = (code) => `[ExitDontLaunchBugReporter] Exiting without the bug reporter. Application will exit with return code ${code}\n`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitDead = async (pid) => { for (let i = 0; i < 100 && alive(pid); i++) await sleep(20); return !alive(pid); };
/** A pid that belonged to a process that has exited: the Camp that started the run before the restart. */
const deadCampPid = () => spawnSync('true').pid;

function rig(t, extraDeps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-adopt-'));
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const agentDir = path.join(hive, 'agents', 'w1');
  const resultsDir = path.join(root, 'scratch', 'w1', 'unity-results', 'req-1');
  const running = path.join(agentDir, 'unity-requests', '.running', 'req-1.json');
  fs.mkdirSync(path.dirname(running), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(running, '{}');
  const mail = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: root, extraDirs: [] }),
    notify: (id, subject, body) => mail.push({ id, subject, body }),
    log: (e) => logs.push(e),
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => [],
    killGraceSec: 0,
    ...extraDeps
  }));
  const fakeUnity = () => {
    const child = spawnHeldShell(['fake-unity', '-logFile', path.join(resultsDir, 'unity.log')], { detached: true });
    child.unref();
    t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
    return child.pid;
  };
  /** owner.json as the broker of the Camp before the restart wrote it. */
  const priorOwner = (over = {}) => fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({
    pid: deadCampPid(), start: '1', startedMs: Date.now() - 10_000, timeoutSec: 600, project: path.join(root, 'proj'), ...over
  }) + '\n');
  const result = () => { try { return JSON.parse(fs.readFileSync(path.join(resultsDir, 'result.json'), 'utf8')); } catch { return null; } };
  /** Ticks until the run has a result (an adopted run is checked on every tick). */
  const tickUntilResult = async () => {
    for (let i = 0; i < 100 && !result(); i++) { await broker.tick(); if (!result()) await sleep(20); }
    return result();
  };
  return { root, agentDir, resultsDir, running, mail, logs, broker, fakeUnity, priorOwner, result, tickUntilResult };
}

test('an adopted run hung at editor startup is recorded with its process state and ended, with no rerun', async (t) => {
  const r = rig(t, { startupStallMinutes: () => 0.01, stallNow: () => Date.now() + 60_000 });
  r.priorOwner();
  const pid = r.fakeUnity();
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), '[MODES] Loading mode Default (0)\nUnloading 22 Unused Serialized files\n');
  const result = await r.tickUntilResult();
  assert.ok(result, 'the adopted run got a result');
  assert.match(result.reason, /hung while starting the editor/);
  assert.equal(await waitDead(pid), true);
  const rows = r.logs.filter((e) => e.kind === 'unity-startup-hang');
  assert.deepEqual(rows.map((e) => e.runId), ['w1/req-1']);
  assert.match(fs.readFileSync(rows[0].state, 'utf8'), new RegExp(`== process ${pid}: /bin/sh -c while read .*fake-unity`));
  assert.equal(r.logs.some((e) => e.kind === 'unity-startup-rerun'), false);
});

test('owner.json records the run as well as its Camp: start time, timeout and project', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-owner-'));
  t.after(() => rmTree(dir));
  writeRunOwner(dir, { startedMs: 1234, timeoutSec: 600, project: '/p' });
  const owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.startedMs, 1234);
  assert.equal(owner.timeoutSec, 600);
  assert.equal(owner.project, '/p');
});

test('a Unity run is not tied to the Camp process: bwrap runs without --die-with-parent', () => {
  const argv = bwrapArgv({ project: '/p', resultsDir: '/r', userDirs: unityUserDirs('/home/u', true), gpuNodes: [], x11Socket: null, unshareNet: true, hiddenDirs: [], command: ['/U'] });
  assert.equal(argv.includes('--die-with-parent'), false);
  assert.ok(argv.includes('--unshare-pid'), 'the run keeps its own pid namespace');
});

test('a run left by the Camp before a restart is adopted at boot: not killed, holds its slot, no result yet', async (t) => {
  const r = rig(t);
  r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  await sleep(200);
  assert.equal(alive(pid), true, 'the adopted run keeps running');
  assert.equal(r.result(), null, 'no result until Unity exits');
  assert.equal(fs.existsSync(r.running), true, 'the request stays in .running');
  const runs = r.broker.activeRuns();
  assert.deepEqual(runs.map((x) => [x.id, x.agentId, x.timeoutSec]), [['w1/req-1', 'w1', 600]]);
  assert.ok(runs[0].ageSec >= 10, 'its age counts from when the run started, not from the adoption');
  assert.ok(r.logs.some((e) => e.kind === 'unity-run-adopted' && e.agentId === 'w1' && e.reqId === 'req-1'), JSON.stringify(r.logs));
  assert.equal(r.logs.some((e) => e.kind === 'unity-orphan-reaped'), false);
  assert.deepEqual(r.mail.filter((m) => /req-1/.test(m.subject)), []);
});

test('when an adopted run exits, its result comes from the Unity log, the request is filed and the requester told once', async (t) => {
  const r = rig(t);
  r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running tests\n' + EXIT_TAIL(0));
  process.kill(-pid, 'SIGKILL');
  assert.equal(await waitDead(pid), true);
  const result = await r.tickUntilResult();
  assert.ok(result, 'the adopted run got a result');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.equal(result.adopted, true);
  assert.equal(fs.existsSync(r.running), false, 'the request left .running');
  assert.deepEqual(r.broker.activeRuns(), [], 'the slot is free');
  const mine = r.mail.filter((m) => m.id === 'w1' && /req-1/.test(m.subject));
  assert.equal(mine.length, 1, JSON.stringify(r.mail));
  assert.match(mine[0].subject, /finished/);
  assert.ok(r.logs.some((e) => e.kind === 'unity-run' && e.reqId === 'req-1' && e.ok === true));
});

test('an adopted run that exits with a failing code, or with no exit line in its log, fails with a reason', async (t) => {
  for (const [log, exitCode] of [[EXIT_TAIL(2), 2], ['Running tests\n', null]]) {
    const r = rig(t);
    r.priorOwner();
    const pid = r.fakeUnity();
    await r.broker.tick();
    fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), log);
    process.kill(-pid, 'SIGKILL');
    await waitDead(pid);
    const result = await r.tickUntilResult();
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.adopted, true);
    assert.match(result.reason, /adopted/i);
  }
});

test('an adopted run past its timeout is killed as a group and gets the timeout result', async (t) => {
  const r = rig(t);
  r.priorOwner({ startedMs: Date.now() - 700_000, timeoutSec: 600 });
  const pid = r.fakeUnity();
  const result = await r.tickUntilResult();
  assert.equal(await waitDead(pid), true, 'the run was killed');
  assert.equal(result.ok, false);
  assert.match(result.reason, /timed out/);
});

test('an adopted run still in its first asset import is not timed out by the timeout it asked for', async (t) => {
  const r = rig(t);
  r.priorOwner({ startedMs: Date.now() - 700_000, timeoutSec: 600 });
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Start importing Assets/a.png using Guid(0)\n');
  const pid = r.fakeUnity();
  await r.broker.tick();
  await r.broker.tick();
  assert.equal(r.broker.activeRuns().length, 1, 'still running');
  assert.equal(alive(pid), true);
  assert.equal(r.result(), null);
});

test('an adopted run is timed from the import end its last Camp recorded, and its result names the part', async (t) => {
  const r = rig(t);
  r.priorOwner({ startedMs: Date.now() - 1_000_000, timeoutSec: 600, importEndedMs: Date.now() - 700_000 });
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Start importing Assets/a.png using Guid(0)\nApplication.AssetDatabase Initial Refresh End\n');
  const pid = r.fakeUnity();
  const result = await r.tickUntilResult();
  assert.equal(await waitDead(pid), true, 'the run was killed');
  assert.match(result.reason, /^timed out after 600s; .*ran out in: test, after an import of 1 asset in 300 s/);
  assert.equal(result.ranOut, 'test');
});

test('a run that ended while no Camp was running gets its real result from unity.log at boot', async (t) => {
  for (const [log, ok, exitCode] of [[EXIT_TAIL(0), true, 0], [EXIT_TAIL(3), false, 3]]) {
    const r = rig(t);
    r.priorOwner();
    fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n' + log);
    await r.broker.tick();
    const result = r.result();
    assert.ok(result, 'the request got its result on the first tick');
    assert.equal(result.ok, ok, JSON.stringify(result));
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.adopted, true);
    if (!ok) assert.match(result.reason, /adopted/i);
    assert.equal(fs.existsSync(r.running), false);
    assert.equal(r.mail.filter((m) => /req-1/.test(m.subject)).length, 1);
  }
});

test('a run that ended with no exit line, or whose owner.json predates adoption, still asks for a resubmit', async (t) => {
  const olderOwner = { startedMs: undefined, timeoutSec: undefined, project: undefined };
  for (const [owner, log] of [[{}, 'Running\n'], [olderOwner, EXIT_TAIL(0)]]) {
    const r = rig(t);
    r.priorOwner(owner);
    fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), log);
    await r.broker.tick();
    const result = r.result();
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.reason, /resubmit/);
    assert.equal(result.adopted, undefined);
  }
});
