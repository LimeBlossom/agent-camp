'use strict';
// Card 564: an adopted Unity run (real child, as in the 2417 adoption tests) whose card was restart-parked
// across the Camp restart lands its result on the card and ends the park, on every finish path.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { UnityBroker } = loadTs('src/main/unityBroker.ts');

const EXIT_TAIL = (code) => `[ExitDontLaunchBugReporter] Exiting without the bug reporter. Application will exit with return code ${code}\n`;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const { until } = require('../test-support/wait.cjs');
const waitDead = async (pid) => { await until(() => !alive(pid)); return true; };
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
    const child = spawn('sh', ['-c', 'sleep 300', 'fake-unity', '-logFile', path.join(resultsDir, 'unity.log')], { detached: true, stdio: 'ignore' });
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
    await until(async () => { await broker.tick(); return !!result(); });
    return result();
  };
  return { root, agentDir, resultsDir, running, mail, logs, broker, fakeUnity, priorOwner, result, tickUntilResult };
}

/** The ledger the broker sees: card c1 restart-parked by w1 (assignee '', releasedBy w1) while its run was in flight. */
function parkedStore() {
  const store = { c1: { id: 'c1', status: 'todo', assignee: '', releasedBy: 'w1', assignment: 'pool', workerWait: { kind: 'restart' } } };
  return {
    store,
    deps: {
      card: (id) => store[id] ?? null,
      jobResult: (agentId, cardId, entry) => {
        const c = store[cardId];
        if (!c || !(c.assignee === agentId || (!c.assignee && c.releasedBy === agentId))) return 'not-applied';
        store[cardId] = { id: c.id, status: 'todo', assignee: agentId, jobResults: [...(c.jobResults ?? []), entry] };
        return 'moved';
      }
    }
  };
}
const withCard = (r) => fs.writeFileSync(r.running, JSON.stringify({ cardId: 'c1' }));

test('adopted success: jobresults entry on card, park cleared, assignee restored to the worker, releasedby cleared', async (t) => {
  const s = parkedStore();
  const r = rig(t, s.deps);
  withCard(r); r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n' + EXIT_TAIL(0));
  process.kill(-pid, 'SIGKILL');
  assert.equal(await waitDead(pid), true);
  assert.ok(await r.tickUntilResult());
  const c = s.store.c1;
  assert.equal(c.jobResults?.length, 1, 'the card carries the adopted run result');
  assert.equal(c.jobResults[0].ok, true);
  assert.equal(c.workerWait, undefined);
  assert.equal(c.assignee, 'w1');
  assert.equal(c.releasedBy, undefined);
});

test('adopted failure: failed jobresult recorded, park cleared, assignee restored', async (t) => {
  const s = parkedStore();
  const r = rig(t, s.deps);
  withCard(r); r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n' + EXIT_TAIL(2));
  process.kill(-pid, 'SIGKILL');
  assert.equal(await waitDead(pid), true);
  assert.ok(await r.tickUntilResult());
  assert.equal(s.store.c1.jobResults?.[0]?.ok, false);
  assert.equal(s.store.c1.workerWait, undefined);
  assert.equal(s.store.c1.assignee, 'w1');
});

test('restart with stale run: interrupted jobresult on card, park cleared, assignee restored', async (t) => {
  for (const log of [EXIT_TAIL(0), 'Running\n']) {
    const s = parkedStore();
    const r = rig(t, s.deps);
    withCard(r); r.priorOwner();
    fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), log);
    await r.broker.tick();
    assert.ok(r.result(), 'the run ended while no Camp ran and got a result');
    assert.equal(s.store.c1.jobResults?.length, 1, 'the card carries it (' + JSON.stringify(log) + ')');
    assert.equal(s.store.c1.workerWait, undefined);
    assert.equal(s.store.c1.assignee, 'w1');
  }
});

test('preflight-reaped run: jobresult recorded, park cleared, assignee restored', async (t) => {
  // A run whose owner.json predates adoption is reaped as infra-unknown: it still reports to its card.
  const s = parkedStore();
  const r = rig(t, s.deps);
  withCard(r);
  fs.writeFileSync(path.join(r.resultsDir, 'owner.json'), JSON.stringify({ pid: spawnSync('true').pid, start: '1' }) + '\n');
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n');
  await r.broker.tick();
  assert.equal(s.store.c1.jobResults?.length, 1);
  assert.equal(s.store.c1.workerWait, undefined);
  assert.equal(s.store.c1.assignee, 'w1');
});

test('restart twice: still parked, one run, released once on result', async (t) => {
  const s = parkedStore();
  const r = rig(t, s.deps);
  withCard(r); r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  await r.broker.tick();
  assert.deepEqual(s.store.c1.workerWait, { kind: 'restart' }, 'still parked while the run is in flight');
  assert.equal(r.broker.activeRuns().length, 1, 'one run');
  fs.writeFileSync(path.join(r.resultsDir, 'unity.log'), 'Running\n' + EXIT_TAIL(0));
  process.kill(-pid, 'SIGKILL');
  assert.equal(await waitDead(pid), true);
  assert.ok(await r.tickUntilResult());
  assert.equal(s.store.c1.jobResults?.length, 1, 'released once on the result');
  assert.equal(s.store.c1.workerWait, undefined);
});
