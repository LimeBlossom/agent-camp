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

const { UnityBroker, groupRunsLog } = loadTs('src/main/unityBroker.ts');

const EXIT_TAIL = (code) => `Application will exit with return code ${code}\n`;
const { until, untilSync } = require('../test-support/wait.cjs');
const { spawnHeldShell } = require('../test-support/held-child.cjs');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function rig(t, { live, reqId = 'req-1', journal, owner = {} }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unity-pf-adopt-')));
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const resultsDir = path.join(hive, 'unity-preflight', 'results', reqId);
  const running = path.join(hive, 'unity-preflight', 'requests', '.running', `${reqId}.json`);
  fs.mkdirSync(path.dirname(running), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(path.join(hive, 'agents'), { recursive: true });
  fs.writeFileSync(running, '{}');
  fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({
    pid: spawnSync('true').pid, start: '1', startedMs: Date.now() - 10_000, timeoutSec: 600, project: path.join(root, 'proj'), ...owner
  }) + '\n');
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => null,
    notify: () => {},
    log: (e) => logs.push(e),
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => [],
    ...(journal ? { earlyoomJournal: async () => journal } : {}),
    killGraceSec: 0
  }));
  let pid = null;
  if (live) {
    const child = spawnHeldShell(['fake-unity', '-logFile', path.join(resultsDir, 'unity.log')], { detached: true });
    child.unref();
    pid = child.pid;
    t.after(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } });
    // Adoption reads the child's cmdline through /proc, which spawn() returning does not promise.
    await until(() => groupRunsLog(pid, resultsDir));
  }
  const result = () => { try { return JSON.parse(fs.readFileSync(path.join(resultsDir, 'result.json'), 'utf8')); } catch { return null; } };
  return { hive, resultsDir, running, logs, broker, pid, result };
}

test('a preflight run alive across a restart is adopted, then its result reaches the preflight', async (t) => {
  const r = await rig(t, { live: true });
  await r.broker.tick();
  assert.equal(r.broker.adopted.get('unity-preflight/req-1')?.stopping, null, 'the adopted run is not being stopped');
  assert.equal(alive(r.pid), true, 'the preflight run keeps running');
  assert.equal(r.result(), null, 'no result until Unity exits');
  assert.equal(fs.existsSync(r.running), true);
  assert.equal(r.logs.some((e) => e.kind === 'unity-orphan-reaped'), false, JSON.stringify(r.logs));
  assert.ok(r.logs.some((e) => e.kind === 'unity-run-adopted' && e.agentId === 'unity-preflight'));
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n' + EXIT_TAIL(0));
  process.kill(-r.pid, 'SIGKILL');
  await until(async () => { await r.broker.tick(); return r.result(); });
  const result = r.result();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.adopted, true);
  assert.equal(fs.existsSync(r.running), false);
  assert.ok(fs.existsSync(path.join(r.hive, 'unity-preflight', 'requests', '.done', 'req-1.json')));
});

test('a preflight run that ended while no Camp ran gets its real result from unity.log', async (t) => {
  const r = await rig(t, { live: false });
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), EXIT_TAIL(0));
  await r.broker.tick();
  const result = r.result();
  assert.ok(result, JSON.stringify(r.logs));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.adopted, true);
});

// Hive log 2026-12-23 03:07: gate run gt-gate-1798015507435-e03j10 was adopted after a restart, and the new Camp's own
// gate request waited on "broker run unity-preflight/gt-gate-1798015507435-e03j10 holds" the gate worktree.
test('a merge gate run whose Camp ended is stopped, not kept for nobody', async (t) => {
  const reqId = 'gt-gate-1798015507435-e03j10';
  const r = await rig(t, { live: true, reqId });
  await r.broker.tick();
  // Checked first: the blocking wait below never ends if no stop was sent.
  assert.equal(r.broker.adopted.get(`unity-preflight/${reqId}`)?.stopping?.why, 'abandoned');
  // The run is this test's own child. Blocking Node until it has exited, without reaping it, makes the next
  // tick write the result beside a zombie on every run, so its death is waited for, not assumed.
  untilSync(() => !groupRunsLog(r.pid, r.resultsDir));
  await r.broker.tick();
  assert.match(r.result()?.reason ?? '', /merge gate that asked for this run ended/);
  await until(() => !alive(r.pid)); // its Unity is stopped
  assert.equal(fs.existsSync(r.running), false);
});

test('a queued merge gate request from an ended Camp is withdrawn, and an awaited one is not', async (t) => {
  const { gateRequestAbandoned, gateRequestSettled, newGateRequestId } = loadTs('src/main/gateRequests.ts');
  const r = await rig(t, { live: false });
  const queue = path.join(r.hive, 'unity-preflight', 'requests');
  fs.writeFileSync(path.join(queue, 'gt-gate-1798013957265-sp1ozt.json'), '{}');
  await r.broker.tick();
  assert.equal(fs.existsSync(path.join(queue, 'gt-gate-1798013957265-sp1ozt.json')), false);
  const failed = JSON.parse(fs.readFileSync(path.join(r.hive, 'unity-preflight', 'results', 'gt-gate-1798013957265-sp1ozt', 'result.json'), 'utf8'));
  assert.match(failed.reason, /merge gate that asked for this run ended/);
  assert.equal(fs.existsSync(path.join(queue, '.failed', 'gt-gate-1798013957265-sp1ozt.json')), true);
  assert.equal(r.logs.some((e) => e.kind === 'unity-preflight-run' && e.reqId === 'gt-gate-1798013957265-sp1ozt' && !e.ok), true);
  const mine = newGateRequestId(1);
  assert.equal(gateRequestAbandoned(mine), false);
  gateRequestSettled(mine);
  assert.equal(gateRequestAbandoned(mine), true);
  assert.equal(gateRequestAbandoned('req-1'), false);
});

// A merge check earlyoom killed while no Camp was watching: nothing of it is alive at boot.
const OOM_LINE = 'Nov 23 19:31:02 devbox earlyoom[1432]: sending SIGTERM to process 88123 uid 1000 "Unity": badness 980, VmRSS 1810 MiB';
const killed = { live: false, journal: OOM_LINE, owner: { unityPids: [88123] } };

for (const [how, log] of [['with no exit line', 'Running\n'], ['with a plain exit code', EXIT_TAIL(137)]]) {
  test(`a preflight run earlyoom killed while no Camp watched, ${how}, is queued again once`, async (t) => {
    const r = await rig(t, killed);
    fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), log);
    await r.broker.tick();
    assert.ok(r.logs.some((e) => e.kind === 'unity-earlyoom-retry' && e.agentId === 'unity-preflight'), JSON.stringify(r.logs));
    assert.ok(fs.existsSync(`${r.resultsDir}-earlyoom/unity.log`), 'the killed run is kept aside');
    assert.doesNotMatch(r.result()?.reason ?? '', /Camp restarted/);
  });
}

test('a gate run earlyoom killed while no Camp watched names the guard and is not queued for nobody', async (t) => {
  const r = await rig(t, { ...killed, reqId: 'gt-gate-1798015507435-e03j10' });
  await r.broker.tick();
  assert.match(r.result()?.reason ?? '', /killed by earlyoom \(low memory\)/);
  assert.equal(r.logs.some((e) => e.kind === 'unity-earlyoom-retry'), false, JSON.stringify(r.logs));
});
