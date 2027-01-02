'use strict';
// Stays real-process because orphan detection scans /proc for a live process group whose -logFile is a results folder.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

// A Unity run that survived a Camp restart (or hung with a frozen log) must not hold the slot
// silently: it is killed as a process group, its request gets a result, the requester is mailed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { spawnHeldShell } = require('../test-support/held-child.cjs');

const { UnityBroker, logStalled } = loadTs('src/main/unityBroker.ts');
const { standupProblems } = loadTs('src/main/standupGate.ts');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitDead = async (pid) => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20)); return !alive(pid); };

function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-orphans-'));
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const agentDir = path.join(hive, 'agents', 'w1');
  const resultsDir = path.join(root, 'scratch', 'w1', 'unity-results', 'req-1');
  fs.mkdirSync(path.join(agentDir, 'unity-requests', '.running'), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  const mail = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: root, extraDirs: [] }),
    notify: (id, subject, body) => mail.push({ id, subject, body }),
    log: (e) => logs.push(e),
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => []
  }));
  /** A stand-in for the orphaned Unity: its own process group, a -logFile in the results folder. */
  const fakeUnity = () => {
    const child = spawnHeldShell(['fake-unity', '-logFile', path.join(resultsDir, 'unity.log')], { detached: true });
    child.unref();
    t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
    return child.pid;
  };
  return { agentDir, resultsDir, mail, logs, broker, fakeUnity };
}

test('an orphan from a prior session with a .running record is killed and its requester told to resubmit', async (t) => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.agentDir, 'unity-requests', '.running', 'req-1.json'), '{}');
  const pid = r.fakeUnity();
  assert.equal(alive(pid), true);
  await r.broker.tick();
  assert.equal(await waitDead(pid), true, 'the orphaned process group was killed');
  const result = JSON.parse(fs.readFileSync(path.join(r.resultsDir, 'result.json'), 'utf8'));
  assert.equal(result.ok, false);
  assert.match(result.reason, /orphaned by a Camp restart/);
  const mine = r.mail.filter((m) => m.id === 'w1' && /req-1/.test(m.subject));
  assert.equal(mine.length, 1, JSON.stringify(r.mail));
  assert.match(mine[0].body, /resubmit/i);
});

test('a live Unity with a hive unity-results logFile and no .running record is still reaped', async (t) => {
  const r = rig(t);
  const pid = r.fakeUnity();
  await r.broker.tick();
  assert.equal(await waitDead(pid), true);
  const result = JSON.parse(fs.readFileSync(path.join(r.resultsDir, 'result.json'), 'utf8'));
  assert.match(result.reason, /orphaned by a Camp restart/);
  assert.equal(r.mail.filter((m) => m.id === 'w1' && /req-1/.test(m.subject)).length, 1);
  assert.ok(r.logs.some((e) => e.kind === 'unity-orphan-reaped'));
});

test('a hung log is detected: no growth for the stall window, but growth or a young run is not', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-stall-'));
  t.after(() => rmTree(dir));
  const log = path.join(dir, 'unity.log');
  fs.writeFileSync(log, 'x');
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(log, old, old);
  const now = Date.now();
  assert.equal(logStalled(log, now - 30 * 60_000, now, 15 * 60), true);
  assert.equal(logStalled(log, now - 5 * 60_000, now, 15 * 60), false, 'a run younger than the window is not stalled');
  fs.utimesSync(log, new Date(), new Date());
  assert.equal(logStalled(log, now - 30 * 60_000, now, 15 * 60), false, 'a growing log is not stalled');
  assert.equal(logStalled(path.join(dir, 'missing.log'), now - 30 * 60_000, now, 15 * 60), true, 'a log never written counts from the start');
});

test('the standup names a Unity run held longer than its timeout', () => {
  const runs = [{ id: 'w1/cs-1', agentId: 'w1', ageSec: 1500, timeoutSec: 600 }, { id: 'w2/ok', agentId: 'w2', ageSec: 100, timeoutSec: 600 }];
  const problems = standupProblems({ agents: [] }, { tasks: [] }, 600, Date.now(), runs);
  assert.ok(problems.some((p) => /w1\/cs-1/.test(p) && /timeout/.test(p)), JSON.stringify(problems));
  assert.ok(!problems.some((p) => /w2\/ok/.test(p)));
});
