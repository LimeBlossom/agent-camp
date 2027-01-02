'use strict';
// What a run holds (its asset source, its mount points, its claimed request) is given back after a Camp restart or a
// start that throws. A restart here is a second broker over the same fake disk and /proc.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { until } = require('../test-support/wait.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker, setBrokerOs } = loadTs('src/main/unityBroker.ts');

const linuxOnly = { skip: process.platform !== 'linux' };
const START_MS = Date.parse('2026-12-23T18:00:00Z');
const LEFT_PID = 4242;

/** Stands in for the overlays, which need a real disk: each mount is bound from a folder of its own. */
const artLayers = {
  has: () => false,
  open: async (run, mounts) => ({ ok: true, value: { overlays: [], binds: mounts.map((m, i) => ({ src: `/fake/layer/${i}`, dst: m.dst })) } }),
  settle: async () => ({}),
  recover: async () => {},
  hasLeftovers: () => false,
  recoveredFor: () => ({}),
  takeUnclaimed: () => [],
  sweepIfDue: async () => {}
};

function harness(t, deps = {}) {
  const disk = installFakeDisk(t, START_MS);
  const home = '/fake/md-unity-holds';
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const main = path.join(home, 'main');
  disk.mkdirSync(path.join(main, 'Assets', 'Pack'), { recursive: true });
  disk.writeFileSync(path.join(main, 'Assets', 'Pack', 'a.png'), 'png');
  const project = (name) => {
    const p = path.join(ws, name);
    disk.mkdirSync(path.join(p, 'Assets'), { recursive: true });
    disk.mkdirSync(path.join(p, 'ProjectSettings'), { recursive: true });
    disk.writeFileSync(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
    return p;
  };
  for (const a of ['a1', 'a2']) disk.mkdirSync(path.join(hive, 'agents', a, 'unity-requests'), { recursive: true });
  disk.mkdirSync(path.join(hive, 'unity-preflight', 'requests'), { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  disk.writeFileSync(bwrap, '');
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  disk.mkdirSync(path.dirname(bin), { recursive: true });
  disk.writeFileSync(bin, '');
  const fio = fakeBrokerIo();
  const newCamp = () => new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (['a1', 'a2'].includes(id) ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: () => {},
    log: () => {},
    io: fio.io,
    artLayers,
    packageCacheSource: () => null,
    gitignoredAssets: () => ({ source: main, folders: ['Assets/Pack'] }),
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    now: () => START_MS,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    ...deps
  }));
  /** The two ways in: an agent's request and a merge gate's. */
  const doors = {
    agent: {
      queue: path.join(hive, 'agents', 'a1', 'unity-requests'),
      results: path.join(hive, 'agents', 'a1', 'unity-results'),
      handle: (broker, f) => broker.handle('a1', f)
    },
    gate: {
      queue: path.join(hive, 'unity-preflight', 'requests'),
      results: path.join(hive, 'unity-preflight', 'results'),
      handle: (broker, f) => broker.handlePreflight(f)
    }
  };
  const request = (queue, id, proj) => {
    const f = path.join(queue, `${id}.json`);
    disk.writeFileSync(f, JSON.stringify({ project: proj, executeMethod: 'Tools.Run', args: ['-quit'] }));
    return f;
  };
  /** Files r1 through a door and lets a Camp's own tick start it; that Camp then never hears of it again. */
  const startAndLeave = async (door, proj) => {
    request(doors[door].queue, 'r1', proj);
    await newCamp().tick();
    await until(() => fio.children.length === 1);
    return path.join(doors[door].results, 'r1');
  };
  /** Shows the run in the results folder as a live process group; the returned call ends it. */
  const keepAlive = (resultsDir) => {
    let alive = true;
    disk.mkdirSync(`/proc/${LEFT_PID}`, { recursive: true });
    disk.writeFileSync(`/proc/${LEFT_PID}/cmdline`, ['unity', '-logFile', path.join(resultsDir, 'unity.log'), ''].join('\0'));
    disk.writeFileSync(`/proc/${LEFT_PID}/stat`, `${LEFT_PID} (unity) S 1 ${LEFT_PID} ${LEFT_PID} 0`);
    setBrokerOs({ fs: disk, kill: () => { if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } });
    return () => { alive = false; };
  };
  return { disk, main, fio, project, newCamp, doors, request, startAndLeave, keepAlive };
}

test('an adopted run keeps a run on its asset source waiting until it ends', linuxOnly, async (t) => {
  const h = harness(t, { agent: () => ({ unity: true, cwd: '/fake/md-unity-holds', extraDirs: [] }) });
  h.disk.mkdirSync(path.join(h.main, 'ProjectSettings'), { recursive: true });
  h.disk.writeFileSync(path.join(h.main, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const end = h.keepAlive(await h.startAndLeave('agent', h.project('Clone1')));
  const camp = h.newCamp();
  await camp.tick();
  assert.equal(camp.activeRuns().length, 1, 'the run was adopted');

  const second = h.request(path.join(path.dirname(path.dirname(h.doors.agent.queue)), 'a2', 'unity-requests'), 'r2', h.main);
  let out = null;
  void camp.handle('a2', second).then((o) => { out = o; });
  await until(() => out || h.fio.children.length > 1);
  assert.equal(h.fio.children.length, 1, 'a Unity on the source must not change art the adopted run reads');
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /a1\/r1 mounts gitignored assets from \/fake\/md-unity-holds\/main/);

  end();
  await camp.tick();
  await until(() => h.fio.children.length === 2);
});

for (const door of ['agent', 'gate']) {
  test(`${door}: a run adopted after a restart has its mount points removed when it ends`, linuxOnly, async (t) => {
    const h = harness(t);
    const proj = h.project('Clone1');
    const mounted = path.join(proj, 'Assets', 'Pack');
    const end = h.keepAlive(await h.startAndLeave(door, proj));
    const camp = h.newCamp();
    await camp.tick();
    assert.equal(h.disk.existsSync(mounted), true, 'the mount point stays while the run lives');
    end();
    await camp.tick();
    assert.equal(h.disk.existsSync(mounted), false);
    assert.equal(h.disk.existsSync(path.join(proj, 'Assets')), true, 'a folder the checkout had stays');
  });

  test(`${door}: a run that ended while no Camp ran has its mount points removed at boot`, linuxOnly, async (t) => {
    const h = harness(t);
    const proj = h.project('Clone1');
    const resultsDir = await h.startAndLeave(door, proj);
    assert.equal(h.disk.existsSync(path.join(proj, 'Assets', 'Pack')), true);
    await h.newCamp().tick();
    assert.equal(h.disk.existsSync(path.join(resultsDir, 'result.json')), true);
    assert.equal(h.disk.existsSync(path.join(proj, 'Assets', 'Pack')), false);
  });

  const throwing = {
    'the console log cannot be opened': (h) => { h.disk.openSync = () => { throw new Error('ENOSPC: no space left'); }; return {}; },
    'the scope wrapper throws': () => ({ wrapUnityScope: () => { throw new Error('scope boom'); } }),
    'the private display throws': () => ({ startDisplay: () => { throw new Error('display boom'); } }),
    'the display fails to stop too': () => ({
      wrapUnityScope: () => { throw new Error('scope boom'); },
      startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => { throw new Error('stop failed'); } })
    }),
    'the private display rejects': () => ({ startDisplay: async () => { throw new Error('display boom'); } })
  };
  for (const [name, breakIt] of Object.entries(throwing)) {
    test(`${door}: when ${name}, the request fails with a result and leaves .running`, linuxOnly, async (t) => {
      const deps = {};
      const h = harness(t, deps);
      Object.assign(deps, breakIt(h));
      const { queue, results, handle } = h.doors[door];
      const out = await handle(h.newCamp(), h.request(queue, 'r1', h.project('Clone1')));
      assert.equal(out.status, 'done');
      assert.equal(h.fio.children.length, 0, 'Unity never started');
      const result = JSON.parse(h.disk.readFileSync(path.join(results, 'r1', 'result.json'), 'utf8'));
      assert.equal(result.ok, false);
      assert.match(result.reason, /^could not start .*(ENOSPC|boom)/);
      assert.equal(h.disk.existsSync(path.join(queue, '.running', 'r1.json')), false);
      assert.equal(h.disk.existsSync(path.join(queue, '.failed', 'r1.json')), true);
    });
  }
}
