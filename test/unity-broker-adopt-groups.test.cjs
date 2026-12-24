'use strict';
// reel581-fire and reel581-floor each had two process groups after a Camp restart (pgids 117831 and 117846,
// 1499683 and 1499688). Only the last was kept, so the other could outlive the kill and report the run again.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { fakeBrokerFs } = require('../test-support/fake-broker-fs.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker, setBrokerOs } = loadTs('src/main/unityBroker.ts');

const START = Date.parse('2026-12-22T21:00:00Z');
const GROUPS = [117831, 117846];

/** A hive with one run whose two groups are alive on a fake /proc; kill() ends them unless they ignore the signal. */
function rig(t, { ignores = () => false, adoptable = true } = {}) {
  const disk = fakeBrokerFs().fs;
  const home = '/fake/md-adopt-groups';
  const hive = path.join(home, 'hive');
  const results = path.join(hive, 'agents', 'a1', 'unity-results', 'reel581-fire');
  const running = path.join(hive, 'agents', 'a1', 'unity-requests', '.running');
  for (const d of [results, running, '/proc/self']) disk.mkdirSync(d, { recursive: true });
  disk.writeFileSync(path.join(running, 'reel581-fire.json'), '{}');
  disk.writeFileSync(path.join(results, 'owner.json'), JSON.stringify(adoptable ? { startedMs: START, timeoutSec: 60, project: '/fake/p' } : {}));
  const live = new Set(GROUPS);
  const proc = (pid, pgid) => {
    disk.mkdirSync(`/proc/${pid}`, { recursive: true });
    disk.writeFileSync(`/proc/${pid}/cmdline`, ['/U', '-logFile', path.join(results, 'unity.log')].join('\0'));
    disk.writeFileSync(`/proc/${pid}/stat`, `${pid} (Unity) S 1 ${pgid} 0`);
  };
  for (const g of GROUPS) proc(g, g);
  const signals = [];
  const kill = (target, sig) => {
    const g = -target;
    if (!live.has(g)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (sig === 0) return;
    signals.push([g, sig]);
    if (!ignores(g, sig)) { live.delete(g); disk.rmSync(`/proc/${g}`); }
  };
  setBrokerOs({ fs: disk, kill });
  t.after(() => setBrokerOs());
  const world = { now: START + 30_000 };
  const logs = [];
  const mail = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: home, extraDirs: [] }),
    notify: (id, subject) => mail.push(subject),
    log: (e) => logs.push(e),
    unityProcesses: () => [],
    killGraceSec: 1,
    now: () => world.now,
    stallMinutes: () => 0
  }));
  const rows = (kind) => logs.filter((e) => e.kind === kind);
  return { broker, world, live, signals, rows, mail };
}

test('two process groups of one run are one adopted run, ended together and reported once', async (t) => {
  const r = rig(t);
  await r.broker.tick();
  assert.equal(r.rows('unity-run-adopted').length, 1);
  r.world.now = START + 61_000;
  await r.broker.tick();
  assert.deepEqual(r.signals, GROUPS.map((g) => [g, 'SIGTERM']));
  await r.broker.tick();
  await r.broker.tick();
  assert.equal(r.rows('unity-run').length, 1);
  assert.equal(r.mail.length, 1);
});

test('the run holds its slot until the last group is gone, which the hard kill reaches', async (t) => {
  const r = rig(t, { ignores: (g, sig) => g === GROUPS[0] && sig === 'SIGTERM' });
  await r.broker.tick();
  r.world.now = START + 61_000;
  await r.broker.tick();
  await r.broker.tick();
  assert.equal(r.rows('unity-run').length, 0);
  assert.equal(r.broker.activeRuns().length, 1);
  r.world.now += 2_000;
  await r.broker.tick();
  assert.deepEqual(r.signals.at(-1), [GROUPS[0], 'SIGKILL']);
  await r.broker.tick();
  assert.equal(r.live.size, 0);
  assert.equal(r.rows('unity-run').length, 1);
});

test('a run too old to adopt has every group killed and one result', async (t) => {
  const r = rig(t, { adoptable: false });
  await r.broker.tick();
  assert.equal(r.live.size, 0);
  assert.equal(r.rows('unity-run').length, 1);
});
