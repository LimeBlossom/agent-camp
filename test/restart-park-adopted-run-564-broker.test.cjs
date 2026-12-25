'use strict';
// Card 564: an adopted Unity run whose card was restart-parked across the Camp restart lands its result on the
// card and ends the park, on every finish path. The disk, /proc and kill are all fake: a real child can be
// missed by a /proc scan, which records the run as interrupted.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { until } = require('../test-support/wait.cjs');
const { UnityBroker, setBrokerOs } = loadTs('src/main/unityBroker.ts');

const EXIT_TAIL = (code) => `[ExitDontLaunchBugReporter] Exiting without the bug reporter. Application will exit with return code ${code}\n`;
const NOW = Date.parse('2026-12-24T06:00:00Z');
// Above Linux's largest pid, so neither can be this process.
const DEAD_CAMP_PID = 5_000_001;
const RUN_PID = 5_000_002;

function rig(t, extraDeps = {}) {
  const disk = installFakeDisk(t, NOW);
  let open = '';
  disk.openSync = (f) => { open = f; return 99; };
  disk.readSync = (fd, buf, offset, length, position) => Buffer.from(disk.readFileSync(open, 'utf8')).copy(buf, offset, position, position + length);
  const live = new Set();
  /** A process group on the fake /proc: it answers kill() until die() ends it. */
  const die = (pid) => { live.delete(pid); disk.rmSync(`/proc/${pid}`); };
  const kill = (target, sig) => {
    const pid = Math.abs(target);
    if (!live.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (sig !== 0) die(pid);
  };
  setBrokerOs({ fs: disk, kill });
  const root = '/fake/unity-adopt';
  const hive = path.join(root, 'hive');
  const agentDir = path.join(hive, 'agents', 'w1');
  const resultsDir = path.join(root, 'scratch', 'w1', 'unity-results', 'req-1');
  const running = path.join(agentDir, 'unity-requests', '.running', 'req-1.json');
  for (const d of [path.dirname(running), resultsDir, '/proc/self']) disk.mkdirSync(d, { recursive: true });
  disk.writeFileSync(running, '{}');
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
    now: () => NOW,
    stallMinutes: () => 0,
    ...extraDeps
  }));
  const fakeUnity = () => {
    live.add(RUN_PID);
    disk.mkdirSync(`/proc/${RUN_PID}`, { recursive: true });
    disk.writeFileSync(`/proc/${RUN_PID}/cmdline`, ['/U', '-logFile', path.join(resultsDir, 'unity.log')].join('\0'));
    disk.writeFileSync(`/proc/${RUN_PID}/stat`, `${RUN_PID} (Unity) S 1 ${RUN_PID} 0`);
    return RUN_PID;
  };
  const writeLog = (text) => disk.writeFileSync(path.join(resultsDir, 'unity.log'), text);
  const writeOwner = (owner) => disk.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify(owner) + '\n');
  /** owner.json as the broker of the Camp before the restart wrote it. */
  const priorOwner = (over = {}) => writeOwner({
    pid: DEAD_CAMP_PID, start: '1', startedMs: NOW - 10_000, timeoutSec: 600, project: path.join(root, 'proj'), ...over
  });
  const withCard = () => disk.writeFileSync(running, JSON.stringify({ cardId: 'c1' }));
  const result = () => { try { return JSON.parse(disk.readFileSync(path.join(resultsDir, 'result.json'), 'utf8')); } catch { return null; } };
  /** Ticks until the run has a result (an adopted run is checked on every tick). */
  const tickUntilResult = async () => {
    await until(async () => { await broker.tick(); return !!result(); });
    return result();
  };
  return { broker, logs, mail, fakeUnity, die, writeLog, writeOwner, priorOwner, withCard, result, tickUntilResult };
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

test('adopted success: jobresults entry on card, park cleared, assignee restored to the worker, releasedby cleared', async (t) => {
  const s = parkedStore();
  const r = rig(t, s.deps);
  r.withCard(); r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  r.writeLog('Running\n' + EXIT_TAIL(0));
  r.die(pid);
  assert.ok(await r.tickUntilResult());
  const c = s.store.c1;
  assert.equal(c.jobResults?.length, 1, 'the card carries the adopted run result');
  assert.equal(c.jobResults[0].ok, true, JSON.stringify(c.jobResults[0]));
  assert.equal(c.workerWait, undefined);
  assert.equal(c.assignee, 'w1');
  assert.equal(c.releasedBy, undefined);
});

test('adopted failure: failed jobresult recorded, park cleared, assignee restored', async (t) => {
  const s = parkedStore();
  const r = rig(t, s.deps);
  r.withCard(); r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  r.writeLog('Running\n' + EXIT_TAIL(2));
  r.die(pid);
  assert.ok(await r.tickUntilResult());
  assert.equal(s.store.c1.jobResults?.[0]?.ok, false);
  assert.equal(s.store.c1.workerWait, undefined);
  assert.equal(s.store.c1.assignee, 'w1');
});

test('restart with stale run: interrupted jobresult on card, park cleared, assignee restored', async (t) => {
  for (const log of [EXIT_TAIL(0), 'Running\n']) {
    const s = parkedStore();
    const r = rig(t, s.deps);
    r.withCard(); r.priorOwner();
    r.writeLog(log);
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
  r.withCard();
  r.writeOwner({ pid: DEAD_CAMP_PID, start: '1' });
  r.writeLog('Running\n');
  await r.broker.tick();
  assert.equal(s.store.c1.jobResults?.length, 1);
  assert.equal(s.store.c1.workerWait, undefined);
  assert.equal(s.store.c1.assignee, 'w1');
});

test('restart twice: still parked, one run, released once on result', async (t) => {
  const s = parkedStore();
  const r = rig(t, s.deps);
  r.withCard(); r.priorOwner();
  const pid = r.fakeUnity();
  await r.broker.tick();
  await r.broker.tick();
  assert.deepEqual(s.store.c1.workerWait, { kind: 'restart' }, 'still parked while the run is in flight');
  assert.equal(r.broker.activeRuns().length, 1, 'one run');
  r.writeLog('Running\n' + EXIT_TAIL(0));
  r.die(pid);
  assert.ok(await r.tickUntilResult());
  assert.equal(s.store.c1.jobResults?.length, 1, 'released once on the result');
  assert.equal(s.store.c1.workerWait, undefined);
});
