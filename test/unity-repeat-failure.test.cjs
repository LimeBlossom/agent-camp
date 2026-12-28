'use strict';
// Card 687: a request that already failed twice the same way, on the same code, does not get a third slot.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { until } = require('../test-support/wait.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');

const START_MS = Date.parse('2026-12-22T19:00:00Z');
const linuxOnly = { skip: process.platform !== 'linux' };
// Fennekin's fable-* captures: timed out at 900 s, resubmitted at 1800 s, unchanged.
const METHOD = 'FireCapture.Run';
const HEALTHY = { load1: 12, cpus: 32, cpuPressure: 3.5, ioPressure: 1.25 };
const BUSY = { load1: 224, cpus: 32, cpuPressure: 80, ioPressure: 40 }; // 12-23 failing windows: 204 to 244

function harness(t, deps = {}) {
  const fs = installFakeDisk(t, START_MS);
  const home = '/fake/md-unity-repeat';
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const project = path.join(ws, 'G1');
  fs.mkdirSync(path.join(project, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  fs.mkdirSync(path.join(hive, 'agents', 'a1', 'unity-requests'), { recursive: true });
  fs.mkdirSync(path.join(hive, 'unity-preflight', 'requests'), { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '', { mode: 0o755 });
  const fio = fakeBrokerIo();
  const logs = [];
  const world = { now: START_MS, code: 'head1:clean', load: HEALTHY, project, hive, fs, fio, logs };
  const make = () => new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: ws, extraDirs: [] }),
    notify: () => {},
    log: (e) => logs.push(e),
    io: fio.io,
    packageCacheSource: () => null,
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    now: () => world.now,
    stallMinutes: () => 0,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    codeState: async () => world.code,
    machineLoad: () => world.load,
    ...deps
  }));
  world.broker = make();
  world.restart = () => { world.broker = make(); };
  let n = 0;
  /** Files a request and runs it to its end. end: 'timeout', Unity's exit code, or the signal that killed it. */
  world.run = async (end, body = {}) => {
    const reqId = `fable${++n}`;
    const f = path.join(hive, 'agents', 'a1', 'unity-requests', `${reqId}.json`);
    const own = typeof body === 'function' ? body(reqId, path.join(hive, 'agents', 'a1', 'unity-results', reqId)) : body;
    fs.writeFileSync(f, JSON.stringify({ project, executeMethod: METHOD, args: ['-quit'], timeoutSec: 900, ...own }));
    const before = fio.children.length;
    let out = null;
    const done = world.broker.handle('a1', f).then((o) => (out = o));
    await until(() => out || fio.children.length > before);
    const spawned = fio.children.length > before;
    if (spawned) {
      const child = fio.children[before];
      if (end === 'timeout') { fio.advance((own.timeoutSec ?? 900) * 1000); child.emit('exit', null, 'SIGTERM'); }
      else if (end === 'stall') { world.now += 16 * 60_000; fio.advance(30_000); child.emit('exit', null, 'SIGTERM'); }
      else if (typeof end === 'number') child.emit('exit', end, null);
      else child.emit('exit', null, end);
    }
    await done;
    return { reqId, spawned, result: out.result };
  };
  return world;
}

const refused = (r) => {
  assert.equal(r.spawned, false, 'Unity must not start');
  assert.equal(r.result.ok, false);
  assert.match(r.result.reason, /^refused: /);
};

test('the third identical request is refused, a longer timeout or not, and names both earlier results', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run('timeout');
  assert.equal((await h.run('timeout', { timeoutSec: 1800 })).spawned, true, 'one failure refuses nothing');
  const r = await h.run('timeout', { timeoutSec: 3600 });
  refused(r);
  for (const id of ['fable1', 'fable2']) {
    assert.match(r.result.reason, new RegExp(`a1/${id} \\(timed out after \\d+s.*result .*${id}.*result\\.json; log `));
  }
  refused(await h.run('timeout'));
});

test('two stalls refuse the third', linuxOnly, async (t) => {
  const h = harness(t, { stallMinutes: () => 15 });
  await h.run('stall');
  await h.run('stall');
  refused(await h.run('stall'));
});

test('two failing exit codes on the same code refuse the third', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run(1);
  await h.run(1);
  refused(await h.run(0));
});

const allows = [
  ['a code change', (h) => { h.code = 'head1:edited'; }, {}],
  ['new args', () => {}, { args: [] }],
  ['a new env', () => {}, { env: { CAPTURE_SEED: '7' } }],
  ['another executeMethod', () => {}, { executeMethod: 'FireCapture.Still' }],
  ['git unable to say what the code is', (h) => { h.code = null; }, {}]
];
for (const [name, change, body] of allows) {
  test(`${name} allows the run`, linuxOnly, async (t) => {
    const h = harness(t);
    await h.run('timeout');
    await h.run('timeout');
    change(h);
    assert.equal((await h.run(0, body)).spawned, true);
  });
}

test('a pass in between starts the count again', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run(1);
  await h.run(0);
  await h.run(1);
  assert.equal((await h.run(1)).spawned, true);
});

test('two overloaded failures do not block; one of two does', linuxOnly, async (t) => {
  const h = harness(t);
  h.load = BUSY;
  await h.run('timeout');
  await h.run('timeout');
  h.load = HEALTHY;
  assert.equal((await h.run('timeout')).spawned, true);
  refused(await h.run(0));
});

const SLOW_DISK = { load1: 72, cpus: 32, cpuPressure: 1, ioPressure: 74 }; // 12-23 12:18 pm: a play mode run timed out on a slow disk

test('timeouts on a slow disk do not block; failed exits on one do', linuxOnly, async (t) => {
  const h = harness(t);
  h.load = SLOW_DISK;
  await h.run('timeout');
  await h.run('timeout');
  assert.equal((await h.run(1)).spawned, true);
  await h.run(1);
  refused(await h.run(0));
});

test('a disk pressure setting of 0 counts every timeout', linuxOnly, async (t) => {
  const h = harness(t, { overloadIoPressure: () => 0 });
  h.load = SLOW_DISK;
  await h.run('timeout');
  await h.run('timeout');
  refused(await h.run(0));
});

test('a killed run counts neither way', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run('SIGKILL');
  await h.run(137);
  assert.equal((await h.run(1)).spawned, true);
  await h.run('SIGTERM');
  assert.equal((await h.run(1)).spawned, true);
  refused(await h.run(0));
});

test('runs that ran out of memory and exited with code 1 do not refuse the next', linuxOnly, async (t) => {
  const GiB = 1024 ** 3;
  const h = harness(t, {
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: true }),
    unityCgroup: {
      available: () => true, sliceOomKills: () => 0, boundSlice: async () => {},
      read: () => ({ heldBytes: 3 * GiB, peakBytes: 4 * GiB, oomKills: 1 })
    }
  });
  for (let i = 0; i < 2; i++) {
    const r = await h.run(1);
    assert.equal(r.result.exitCode, 1);
    assert.match(r.result.reason, /^ran out of its memory limit/);
  }
  assert.equal((await h.run(1)).spawned, true);
});

// stars-before3/4/5 and bc-sibling-review-3/4/5: every resubmit named its outputs after its own request id.
test('output names taken from the request id or its results folder do not make a new request', linuxOnly, async (t) => {
  const h = harness(t);
  const named = (extra) => (id, results) => ({
    args: ['-quit', '-executeTag', id], env: { FIRE_OUT: `${results}/stars`, BC_TAG: `tag-${id}`, BATTLE_UI_OUT: `/shots/${id}` }, ...extra
  });
  const { requestKey } = loadTs('src/main/unityRepeat.ts');
  const keyOf = (id, out) => requestKey('/p', METHOD, ['-executeTag', id], { OUT: out, TAG: id }, { reqId: id, resultsDirs: [`/r/${id}`] });
  assert.equal(keyOf('stars-before3', '/r/stars-before3/a'), keyOf('stars-before4', '/r/stars-before4/b'));
  assert.notEqual(keyOf('stars-before3', '/elsewhere/a'), keyOf('stars-before4', '/elsewhere/b'));
  const env = (id, results) => ({ args: ['-quit'], env: named()(id, results).env });
  await h.run('timeout', env);
  await h.run('timeout', env);
  refused(await h.run(0, env));
});

test('the -testResults file name, given, bare or absent, does not make a new request', linuxOnly, async (t) => {
  const h = harness(t);
  const base = ['-runTests', '-testPlatform', 'EditMode'];
  await h.run('timeout', { args: [...base, '-testResults', 'one.xml'] });
  await h.run('timeout', { args: [...base, '-testResults'] });
  refused(await h.run(0, { args: base }));
  refused(await h.run(0, (id) => ({ args: [...base, '-testResults', `${id}.xml`] })));
});

// gauntlet-editmode-e2e-1/2/4 all exited 133; 717-probe2 exited 255 on a double fault.
for (const code of [133, 139, 255]) {
  test(`exit ${code} is a failing exit, not a kill`, linuxOnly, async (t) => {
    const h = harness(t);
    await h.run(code);
    await h.run(code);
    refused(await h.run(0));
  });
}

test('exits 130, 137 and 143 mean someone stopped the run; an environment failure never counts', () => {
  const { outcomeOf } = loadTs('src/main/unityRepeat.ts');
  for (const exitCode of [130, 137, 143]) assert.equal(outcomeOf({ ok: false, exitCode, reason: 'x' }), null, String(exitCode));
  assert.equal(outcomeOf({ ok: false, exitCode: 1, reason: 'x', environment: true }), null);
  assert.equal(outcomeOf({ ok: false, exitCode: null, reason: 'stalled: no progress', environment: true }), null);
});

test('a refused request names no log of its own', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run(1);
  await h.run(1);
  const r = await h.run(0);
  refused(r);
  assert.equal(r.result.logPath, null);
});

test('the count survives a Camp restart', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run('timeout');
  h.restart();
  await h.run('timeout');
  h.restart();
  refused(await h.run(0));
});

test('limit 0 turns it off; a bad value means 2', linuxOnly, async (t) => {
  let limit = 0;
  const h = harness(t, { repeatFailureLimit: () => limit });
  for (let i = 0; i < 3; i++) assert.equal((await h.run(1)).spawned, true);
  limit = -3;
  await h.run(1);
  await h.run(1);
  refused(await h.run(0));
});

test('a merge gate run is never refused', linuxOnly, async (t) => {
  const h = harness(t);
  await h.run(1);
  await h.run(1);
  const f = path.join(h.hive, 'unity-preflight', 'requests', 'gate1.json');
  h.fs.writeFileSync(f, JSON.stringify({ project: h.project, executeMethod: METHOD, args: ['-quit'] }));
  const done = h.broker.handlePreflight(f);
  await until(() => h.fio.children.length > 2);
  h.fio.children[2].emit('exit', 0, null);
  assert.equal((await done).result.ok, true);
});

test('unity-run-start and unity-run rows carry load, pressure and the instance count', linuxOnly, async (t) => {
  const h = harness(t, { unityProcesses: () => [{ pid: 1, argv: ['/U'], projectPath: '/elsewhere' }] });
  await h.run(0);
  for (const kind of ['unity-run-start', 'unity-run']) {
    const row = h.logs.find((e) => e.kind === kind);
    assert.deepEqual([row.load1, row.cpuPressure, row.ioPressure, row.unityInstances], [12, 3.5, 1.25, 2], kind);
  }
});

test('the live broker is wired to the code state, the load and its settings', () => {
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  const deps = unityBrokerConfigDeps(() => ({ unityRepeatFailureLimit: 5, unityOverloadLoadPerCore: 9, unityOverloadIoPressure: 70 }));
  assert.equal(deps.repeatFailureLimit(), 5);
  assert.equal(deps.overloadLoadPerCore(), 9);
  assert.equal(deps.overloadIoPressure(), 70);
  assert.equal(typeof deps.codeState, 'function');
  assert.equal(typeof deps.machineLoad, 'function');
});

test('reasons the broker really wrote are sorted as hang, exit or neither', () => {
  const { outcomeOf } = loadTs('src/main/unityRepeat.ts');
  const of = (reason, exitCode = null) => outcomeOf({ ok: false, exitCode, reason });
  assert.equal(of('stalled: no progress (unity.log, console.log or Library) for 15 minutes; the process group was killed (run adopted after a Camp restart)'), 'hang');
  assert.equal(of('hung after work; output kept: Unity logged its shutdown then wrote nothing for 2 minutes; the process group was killed'), 'hang');
  const { logLoopReason } = loadTs('src/main/unityLogLoop.ts');
  assert.equal(of(logLoopReason('Failed to create GICache directory', 10)), 'hang');
  assert.equal(of('Unity exited with code 1; see unity.log', 1), 'exit');
  assert.equal(of('orphaned by a Camp restart: its Unity process kept running with no broker, so its process group was killed; resubmit the request'), null);
  assert.equal(of('Camp restarted while this run was in flight; resubmit'), null);
  assert.equal(of('cancelled by its requester; the process group was killed'), null);
  assert.equal(of('earlyoom killed Unity: memory', 1), null);
});
