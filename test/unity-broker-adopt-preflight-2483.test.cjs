'use strict';
// Stays real-process because adoption of a preflight run is judged on a live process group read through /proc.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

// Card task-20261208230937-2483: a merge-preflight Unity run alive across a Camp restart is adopted at
// boot like a card run (2417): not reaped, and its result lands in the preflight's results folder.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');

const EXIT_TAIL = (code) => `Application will exit with return code ${code}\n`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function rig(t, { live }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unity-pf-adopt-')));
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const resultsDir = path.join(hive, 'unity-preflight', 'results', 'req-1');
  const running = path.join(hive, 'unity-preflight', 'requests', '.running', 'req-1.json');
  fs.mkdirSync(path.dirname(running), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(path.join(hive, 'agents'), { recursive: true });
  fs.writeFileSync(running, '{}');
  fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({
    pid: spawnSync('true').pid, start: '1', startedMs: Date.now() - 10_000, timeoutSec: 600, project: path.join(root, 'proj')
  }) + '\n');
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => null,
    notify: () => {},
    log: (e) => logs.push(e),
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => [],
    killGraceSec: 0
  }));
  let pid = null;
  if (live) {
    const child = spawn('sh', ['-c', 'sleep 300', 'fake-unity', '-logFile', path.join(resultsDir, 'unity.log')], { detached: true, stdio: 'ignore' });
    child.unref();
    pid = child.pid;
    t.after(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } });
  }
  const result = () => { try { return JSON.parse(fs.readFileSync(path.join(resultsDir, 'result.json'), 'utf8')); } catch { return null; } };
  return { hive, resultsDir, running, logs, broker, pid, result };
}

test('a preflight run alive across a restart is adopted, then its result reaches the preflight', async (t) => {
  const r = rig(t, { live: true });
  await r.broker.tick();
  await sleep(200);
  assert.equal(alive(r.pid), true, 'the preflight run keeps running');
  assert.equal(r.result(), null, 'no result until Unity exits');
  assert.equal(fs.existsSync(r.running), true);
  assert.equal(r.logs.some((e) => e.kind === 'unity-orphan-reaped'), false, JSON.stringify(r.logs));
  assert.ok(r.logs.some((e) => e.kind === 'unity-run-adopted' && e.agentId === 'unity-preflight'));
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n' + EXIT_TAIL(0));
  process.kill(-r.pid, 'SIGKILL');
  for (let i = 0; i < 100 && !r.result(); i++) { await r.broker.tick(); if (!r.result()) await sleep(20); }
  const result = r.result();
  assert.ok(result, 'the adopted preflight run got a result');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.adopted, true);
  assert.equal(fs.existsSync(r.running), false);
  assert.ok(fs.existsSync(path.join(r.hive, 'unity-preflight', 'requests', '.done', 'req-1.json')));
});

test('a preflight run that ended while no Camp ran gets its real result from unity.log', async (t) => {
  const r = rig(t, { live: false });
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), EXIT_TAIL(0));
  await r.broker.tick();
  const result = r.result();
  assert.ok(result, JSON.stringify(r.logs));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.adopted, true);
});
