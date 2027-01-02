'use strict';
// Stays real-process because an adopted run's mount cleanup and stall kill are judged on a live process group read through /proc.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

// Card task-20261208230934-2482: a run adopted after a Camp restart ends like a run of ours. The mount
// points its old Camp made are removed, its scope gets the gaming-mode properties again, and a stalled
// adopted run is stopped by the stall watch.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { spawnHeldShell } = require('../test-support/held-child.cjs');

const { UnityBroker, updateRunOwner, writeRunOwner } = loadTs('src/main/unityBroker.ts');

const EXIT_TAIL = (code) => `[ExitDontLaunchBugReporter] Exiting without the bug reporter. Application will exit with return code ${code}\n`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitDead = async (pid) => { for (let i = 0; i < 150 && alive(pid); i++) await sleep(20); return !alive(pid); };

function rig(t, extraDeps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-adopt2-'));
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const agentDir = path.join(hive, 'agents', 'w1');
  const resultsDir = path.join(root, 'scratch', 'w1', 'unity-results', 'req-1');
  const running = path.join(agentDir, 'unity-requests', '.running', 'req-1.json');
  fs.mkdirSync(path.dirname(running), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(running, '{}');
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: root, extraDirs: [] }),
    notify: () => {},
    log: () => {},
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
  const priorOwner = (over = {}) => fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({
    pid: spawnSync('true').pid, start: '1', startedMs: Date.now() - 10_000, timeoutSec: 600, project: path.join(root, 'proj'), ...over
  }) + '\n');
  const result = () => { try { return JSON.parse(fs.readFileSync(path.join(resultsDir, 'result.json'), 'utf8')); } catch { return null; } };
  const tickUntilResult = async () => {
    for (let i = 0; i < 150 && !result(); i++) { await broker.tick(); if (!result()) await sleep(20); }
    return result();
  };
  return { root, resultsDir, broker, fakeUnity, priorOwner, result, tickUntilResult };
}

test('updateRunOwner adds facts to owner.json and keeps the Camp and run fields', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-owner2-'));
  t.after(() => rmTree(dir));
  writeRunOwner(dir, { startedMs: 5, timeoutSec: 60, project: '/p' });
  updateRunOwner(dir, { scopeUnit: 'u.scope', createdMounts: ['/a'], mounts: [{ src: '/s', dst: '/a' }] });
  const o = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
  assert.equal(o.pid, process.pid);
  assert.equal(o.startedMs, 5);
  assert.equal(o.scopeUnit, 'u.scope');
  assert.deepEqual(o.createdMounts, ['/a']);
  assert.deepEqual(o.mounts, [{ src: '/s', dst: '/a' }]);
});

test('an adopted run that ends has its old Camp\'s mount points removed, and only those', async (t) => {
  const r = rig(t);
  const proj = path.join(r.root, 'proj');
  const made = path.join(proj, 'Assets', 'Big');
  const kept = path.join(proj, 'Assets', 'Existing');
  fs.mkdirSync(made, { recursive: true });
  fs.mkdirSync(kept, { recursive: true });
  r.priorOwner({
    mounts: [{ src: '/src/Big', dst: made }, { src: '/src/Existing', dst: kept }],
    createdMounts: [made]
  });
  const pid = r.fakeUnity();
  await r.broker.tick();
  assert.equal(fs.existsSync(made), true, 'the mount point stays while the run lives');
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), EXIT_TAIL(0));
  process.kill(-pid, 'SIGKILL');
  await waitDead(pid);
  assert.ok(await r.tickUntilResult());
  assert.equal(fs.existsSync(made), false, 'the folder the old Camp created is gone');
  assert.equal(fs.existsSync(kept), true, 'a folder the checkout already had stays');
});

test('an adopted run gets the gaming-mode properties on its scope, and none once it ends', async (t) => {
  const calls = [];
  const r = rig(t, { gamingMode: () => true, setScopeProperties: async (unit, props) => { calls.push([unit, props]); } });
  r.priorOwner({ scopeUnit: 'unity-broker-1-abc.scope' });
  const pid = r.fakeUnity();
  await r.broker.tick();
  await sleep(100);
  assert.equal(calls.length, 1, JSON.stringify(calls));
  assert.equal(calls[0][0], 'unity-broker-1-abc.scope');
  assert.ok(calls[0][1].some((p) => /^CPUQuota=.+/.test(p)), JSON.stringify(calls[0][1]));
  await r.broker.setGamingMode(false);
  assert.equal(calls.length, 2, 'a later mode change reaches the adopted scope too');
  assert.deepEqual(calls[1][1].slice(0, 1), ['CPUQuota=']);
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), EXIT_TAIL(0));
  process.kill(-pid, 'SIGKILL');
  await waitDead(pid);
  assert.ok(await r.tickUntilResult());
  await r.broker.setGamingMode(true);
  assert.equal(calls.length, 2, 'the ended run is no longer touched');
});

test('an adopted run with no scope recorded is adopted without touching any scope', async (t) => {
  const calls = [];
  const r = rig(t, { gamingMode: () => true, setScopeProperties: async (u) => { calls.push(u); } });
  r.priorOwner();
  r.fakeUnity();
  await r.broker.tick();
  await sleep(50);
  assert.deepEqual(calls, []);
});

test('the stall watch stops an adopted run whose log has gone quiet', async (t) => {
  const r = rig(t, { stallMinutes: () => 1 });
  const proj = path.join(r.root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  // The run started 10 minutes ago and its log last moved then.
  const log = path.join(r.resultsDir, 'unity.log');
  fs.writeFileSync(log, 'Running\n');
  const old = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(log, old, old);
  r.priorOwner({ startedMs: Date.now() - 10 * 60_000, timeoutSec: 7200 });
  const pid = r.fakeUnity();
  await r.broker.tick();
  assert.equal(await waitDead(pid), true, 'the stalled run was signalled');
  const result = await r.tickUntilResult();
  assert.equal(result.ok, false);
  assert.match(result.reason, /stall/i);
  assert.equal(result.adopted, true);
});

test('the stall watch leaves an adopted run alone while its log is moving', async (t) => {
  const r = rig(t, { stallMinutes: () => 1 });
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n');
  r.priorOwner({ startedMs: Date.now() - 10 * 60_000, timeoutSec: 7200 });
  const pid = r.fakeUnity();
  await r.broker.tick();
  await sleep(150);
  assert.equal(alive(pid), true);
});
