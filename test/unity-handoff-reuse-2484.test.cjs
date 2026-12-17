'use strict';
// Stays real-process because it runs the real python display helper and real process groups to prove a restarted Camp reuses the handed-off display.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

// Card task-20261208230940-2484 (leftovers of 2417): the quit-time handoff of a private display whose
// run is still alive, and the identity check that stops a reused process-group number being read as the run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { UnityBroker, startPrivateDisplay, stopAllUnityDisplays, groupRunsLog } = loadTs('src/main/unityBroker.ts');
const { UNITY_DISPLAY_HELPER } = loadTs('src/main/unityDisplayHelper.ts');
const hasPython = spawnSync('python3', ['-c', 'pass']).status === 0;
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } // a zombie is dead
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Polls for the event (a pid gone); the deadline is only a hang guard, far past any loaded-suite delay.
const EVENT_DEADLINE_MS = 60000;
const waitFor = async (fn, ms = EVENT_DEADLINE_MS) => { for (let i = 0; i < ms / 50 && !fn(); i++) await sleep(50); return fn(); };
const displayDirs = new WeakMap();

function sleeper(t, argv = ['sleep', '300']) {
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' });
  child.unref();
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  return child.pid;
}

/** The real helper over a stand-in Xvfb that reports display 7; its socket is a plain file in a temp dir. */
async function display(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-quit-'));
  t.after(() => rmTree(dir));
  const helper = path.join(dir, 'unity-display.py');
  fs.writeFileSync(helper, UNITY_DISPLAY_HELPER);
  const server = path.join(dir, 'Xvfb');
  fs.writeFileSync(server, '#!/usr/bin/env node\nrequire("fs").writeFileSync(require("path").join(__dirname, "server.pid"), String(process.pid));\nconst fd = Number(process.argv[process.argv.indexOf("-displayfd") + 1]);\nrequire("fs").writeSync(fd, "7\\n");\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'X7'), '');
  const d = await startPrivateDisplay(helper, server, process.env, 30, dir);
  assert.ok(!('error' in d), JSON.stringify(d));
  t.after(() => d.stop());
  displayDirs.set(d, dir);
  return d;
}
/** The pid of the stand-in X server: the helper's child. */
const serverPidOf = (d) => Number(fs.readFileSync(path.join(displayDirs.get(d), 'server.pid'), 'utf8'));
const groupExists = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }; // the broker's own probe

test('quit: a display whose run group is alive is handed off, not stopped', { skip: !hasPython }, async (t) => {
  const d = await display(t);
  const server = serverPidOf(d);
  assert.ok(server > 0, 'found the stand-in X server');
  d.watch(sleeper(t));
  await stopAllUnityDisplays();
  await sleep(1500);
  assert.equal(alive(server), true, 'the X server stays up for the run');
});

test('quit: a display with no run, or whose run group is gone, is stopped', { skip: !hasPython }, async (t) => {
  const a = await display(t);
  const serverA = serverPidOf(a);
  assert.ok(serverA > 0 && alive(serverA), 'captured the live stand-in X server pid');
  await stopAllUnityDisplays();
  assert.equal(await waitFor(() => !alive(serverA)), true, 'unwatched display stopped');

  const b = await display(t);
  const serverB = serverPidOf(b);
  assert.ok(serverB > 0 && alive(serverB), 'captured the live stand-in X server pid');
  const run = sleeper(t);
  b.watch(run);
  process.kill(-run, 'SIGKILL');
  // A killed leader stays a zombie (group still present) until reaped; the broker releases while the group exists.
  assert.ok(await waitFor(() => !groupExists(run)), 'the SIGKILLed run group never disappeared');
  const calls = [];
  const { stop, release } = b;
  b.stop = (...a) => { calls.push('stop'); return stop.apply(b, a); };
  b.release = (...a) => { calls.push('release'); return release.apply(b, a); };
  await stopAllUnityDisplays();
  assert.ok(calls.includes('stop') && !calls.includes('release'), 'a gone run group is stopped, not released: ' + calls);
  assert.equal(await waitFor(() => !alive(serverB)), true, 'display of a finished run stopped');
});

test('groupRunsLog: only a group with a member whose -logFile is this run\'s unity.log counts as the run', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-reuse-'));
  t.after(() => rmTree(dir));
  const run = sleeper(t, ['sh', '-c', 'sleep 300', 'fake-unity', '-logFile', path.join(dir, 'unity.log')]);
  const other = sleeper(t);
  assert.equal(groupRunsLog(run, dir), true);
  assert.equal(groupRunsLog(other, dir), false, 'an unrelated live group is not the run');
  assert.equal(groupRunsLog(run, path.join(dir, 'elsewhere')), false, 'a run with another results folder is not this run');
});

test('an adopted run whose pgid now names an unrelated live group is finished, and the stranger is left alone', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-reuse-adopt-'));
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const resultsDir = path.join(root, 'scratch', 'w1', 'unity-results', 'req-1');
  const running = path.join(hive, 'agents', 'w1', 'unity-requests', '.running', 'req-1.json');
  fs.mkdirSync(path.dirname(running), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(running, '{}');
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: root, extraDirs: [] }),
    notify: () => {}, log: () => {},
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => [], killGraceSec: 0
  }));
  // timeoutSec 1 and started long ago: a live run would be signalled on the first tick.
  fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({
    pid: spawnSync('true').pid, start: '1', startedMs: Date.now() - 60_000, timeoutSec: 1, project: path.join(root, 'proj')
  }) + '\n');
  const unity = sleeper(t, ['sh', '-c', 'sleep 300', 'fake-unity', '-logFile', path.join(resultsDir, 'unity.log')]);
  await broker.tick();
  const adopted = broker.adopted.get('w1/req-1');
  assert.ok(adopted, 'adopted');
  // The run's group ended and the number now belongs to someone else.
  const stranger = sleeper(t);
  adopted.pgid = stranger;
  process.kill(-unity, 'SIGKILL');
  for (let i = 0; i < 50 && !fs.existsSync(path.join(resultsDir, 'result.json')); i++) { await broker.tick(); await sleep(20); }
  assert.equal(fs.existsSync(path.join(resultsDir, 'result.json')), true, 'the run was finished');
  assert.equal(alive(stranger), true, 'the unrelated group was not signalled');
});
