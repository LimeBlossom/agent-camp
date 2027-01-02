'use strict';
// Card task-20261222052918-585: Unity runs live in unity.slice, and a run starts by the memory it is expected to
// need. The 11273056256-byte peak is unity-broker-45-mxy8w75o.scope's, the WebGL build that stalled agents.slice.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker, setBrokerOs } = loadTs('src/main/unityBroker.ts');
const linuxOnly = { skip: process.platform !== 'linux' };
const GiB = 1024 ** 3;
const WEBGL_PEAK = 11273056256;
const WAIT_RAN_CEILING_MS = 60_000; // only turns a real hang into a failure

function fakeCgroup() {
  const scopes = new Map();
  const bounds = [];
  const state = { sliceOom: 0, available: true };
  return {
    scopes, bounds, state,
    api: {
      available: () => state.available,
      read: (unit) => scopes.get(unit) ?? null,
      sliceOomKills: () => state.sliceOom,
      boundSlice: async (props) => { bounds.push(props); }
    }
  };
}
const sample = (heldGb, peakBytes = heldGb * GiB, oomKills = 0) => ({ heldBytes: heldGb * GiB, peakBytes, oomKills });
const meminfo = (gb) => () => `MemAvailable: ${Math.round(gb * 1024 * 1024)} kB\n`;

function harness(t, deps = {}, shared = null) {
  const disk = shared?.disk ?? installFakeDisk(t, Date.parse('2026-12-21T05:00:00Z'));
  const home = '/fake/md-unity-admit';
  const fio = fakeBrokerIo();
  const cg = shared?.cg ?? fakeCgroup();
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const project = (name) => {
    const p = path.join(ws, name);
    disk.mkdirSync(path.join(p, 'ProjectSettings'), { recursive: true });
    disk.writeFileSync(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
    disk.writeFileSync(path.join(p, 'ProjectSettings', 'ProjectSettings.asset'), `  companyName: Studio\n  productName: ${name}\n`);
    return p;
  };
  const agents = ['a1', 'a2', 'a3', 'a4', 'a5'];
  for (const a of agents) disk.mkdirSync(path.join(hive, 'agents', a, 'unity-requests'), { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  disk.writeFileSync(bwrap, '', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  disk.mkdirSync(path.dirname(bin), { recursive: true });
  disk.writeFileSync(bin, '', { mode: 0o755 });
  const notes = [];
  const logs = [];
  const units = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (agents.includes(id) ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    io: fio.io,
    packageCacheSource: () => null,
    wrapUnityScope: (unit, gaming, file, args, limits) => { units.push({ unit, limits }); return { file, args, scoped: cg.state.available }; },
    unityCgroup: cg.api,
    agentCooldownSec: () => 0,
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    unityProcesses: () => [],
    ...deps
  }));
  broker.recovered = true; // no restart to recover from: tick() only samples and reads the queues
  let n = 0;
  const request = (agent, proj, extra = {}) => {
    const f = path.join(hive, 'agents', agent, 'unity-requests', `r${++n}.json`);
    disk.writeFileSync(f, JSON.stringify({ project: proj, args: ['-quit'], executeMethod: 'Tools.Run', ...extra }));
    return f;
  };
  const waitRan = async (k) => {
    const deadline = Date.now() + WAIT_RAN_CEILING_MS;
    while (fio.children.length < k && Date.now() < deadline) await new Promise((r) => setImmediate(r));
    assert.equal(fio.children.length, k, `${k} Unity runs started`);
  };
  // Starts a request and returns its pending outcome once Unity is spawned.
  const start = async (agent, proj, extra) => {
    const at = fio.children.length;
    const outcome = broker.handle(agent, request(agent, proj, extra));
    await waitRan(at + 1);
    return { outcome, child: fio.children[at], unit: units[at].unit };
  };
  const exit = async (run, code = 0, signal = null) => { run.child.emit('exit', code, signal); return (await run.outcome).result; };
  const history = (kinds) => disk.writeFileSync(path.join(hive, 'unity-memory-history.json'), JSON.stringify(kinds));
  const gateRequest = (proj, extra = {}) => {
    const dir = path.join(hive, 'unity-preflight', 'requests');
    disk.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `pf-${++n}.json`);
    disk.writeFileSync(f, JSON.stringify({ project: proj, args: ['-quit'], executeMethod: 'ReleaseCompileCheck.Run', ...extra }));
    return f;
  };
  const startGate = async (proj, extra) => {
    const at = fio.children.length;
    const outcome = broker.handlePreflight(gateRequest(proj, extra));
    await waitRan(at + 1);
    return { outcome, child: fio.children[at], unit: units[at].unit };
  };
  /** The outcome of a request that must not start Unity; a started one fails here instead of never resolving. */
  const refused = async (submit) => {
    const at = fio.children.length;
    let out = null;
    void submit().then((o) => { out = o; });
    while (!out && fio.children.length === at) await new Promise((r) => setImmediate(r));
    assert.equal(fio.children.length, at, 'no Unity starts');
    return out;
  };
  const refuseGate = (f) => refused(() => broker.handlePreflight(f));
  const refuse = (agent, f) => refused(() => broker.handle(agent, f));
  const saved = () => JSON.parse(disk.readFileSync(path.join(hive, 'unity-memory-history.json'), 'utf8'));
  return { disk, cg, hive, broker, notes, logs, units, fio, project, request, start, exit, waitRan, history, gateRequest, startGate, saved, refuse, refuseGate };
}

/** A run the Camp before a restart left in the preflight queue: its files and a /proc entry on the fake disk. */
function leftRunning(h, proj, memory, reqId = 'pf-left') {
  const resultsDir = path.join(h.hive, 'unity-preflight', 'results', reqId);
  const running = path.join(h.hive, 'unity-preflight', 'requests', '.running');
  for (const d of [resultsDir, running, '/proc/4242']) h.disk.mkdirSync(d, { recursive: true });
  h.disk.writeFileSync(path.join(running, `${reqId}.json`), '{}');
  h.disk.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({ startedMs: Date.now(), timeoutSec: 600, project: proj, scopeUnit: 'left.scope', memory }));
  h.disk.writeFileSync('/proc/4242/cmdline', ['unity', '-logFile', path.join(resultsDir, 'unity.log'), ''].join('\0'));
  h.disk.writeFileSync('/proc/4242/stat', '4242 (unity) S 1 4242 4242 0');
  let alive = true;
  let open = ''; // the fake disk reads nothing by descriptor, and the exit code is read from the log's tail
  h.disk.openSync = (p) => { open = p; return 99; };
  h.disk.readSync = (_fd, buf, at, len, pos) => Buffer.from(h.disk.readFileSync(open)).copy(buf, at, pos, pos + len);
  setBrokerOs({ fs: h.disk, kill: () => { if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } });
  h.broker.recovered = false;
  return {
    exit: async (code) => {
      alive = false;
      h.disk.writeFileSync(path.join(resultsDir, 'unity.log'), `Application will exit with return code ${code}\n`);
      await h.broker.tick();
      return JSON.parse(h.disk.readFileSync(path.join(resultsDir, 'result.json'), 'utf8'));
    }
  };
}
const kind = (name, method = 'Tools.Run') => `Studio/${name}|${method}`;

test('a scoped run is bounded in unity.slice from the settings, and the slice limits are set from code', linuxOnly, async (t) => {
  const h = harness(t, { memorySettings: () => ({ sliceHighGb: 9, sliceMaxGb: 11 }) });
  const run = await h.start('a1', h.project('G1'));
  assert.deepEqual(h.units[0].limits, { highGb: 9, maxGb: 11, swapGb: 4, weight: 25 });
  assert.deepEqual(h.cg.bounds[0], ['MemoryHigh=9G', 'MemoryMax=11G', 'MemorySwapMax=4G', 'CPUWeight=25', 'IOWeight=25']);
  await h.exit(run);
});

test('Unity scopes sit beside agents.slice with the slice bound, and leaving gaming mode restores it', () => {
  const { unityScopePrefix, unityGamingProperties } = loadTs('src/main/agentScope.ts');
  const args = unityScopePrefix('unity-broker-1.scope', false);
  assert.ok(args.includes('--slice=unity.slice'), args.join(' '));
  assert.ok(args.includes('--property=MemoryHigh=12G') && args.includes('--property=MemoryMax=14G'), args.join(' '));
  assert.ok(unityGamingProperties(false).includes('MemoryHigh=12G'));
  const small = unityScopePrefix('u.scope', true, { highGb: 4, maxGb: 5, swapGb: 4, weight: 25 });
  assert.ok(small.includes('--property=MemoryHigh=4G') && small.includes('--property=MemoryMax=5G'), small.join(' '));
});

test('bad slice settings fall back: high must be below max, else both defaults', () => {
  const { unitySliceLimits } = loadTs('src/main/unitySlice.ts');
  for (const bad of [{ sliceHighGb: 14, sliceMaxGb: 14 }, { sliceHighGb: 20, sliceMaxGb: 10 }, { sliceHighGb: -1, sliceMaxGb: 10 }, { sliceHighGb: 'x', sliceMaxGb: 8 }]) {
    const got = unitySliceLimits(bad);
    assert.deepEqual([got.highGb, got.maxGb], [12, 14], JSON.stringify(bad));
  }
  assert.equal(unitySliceLimits({ sliceSwapGb: -2, sliceWeight: 0 }).swapGb, 4);
});

test('the run row carries the peaks, and the kind remembers what the run held, not its page cache', linuxOnly, async (t) => {
  const h = harness(t);
  const run = await h.start('a1', h.project('G1'));
  h.cg.scopes.set(run.unit, sample(7, WEBGL_PEAK));
  await h.broker.tick();
  h.cg.scopes.set(run.unit, sample(3, WEBGL_PEAK));
  await h.broker.tick();
  h.cg.scopes.delete(run.unit);
  await h.exit(run);
  const row = h.logs.find((e) => e.kind === 'unity-run');
  assert.equal(row.peakGb, 10.5);
  assert.equal(row.heldPeakGb, 7);
  const saved = JSON.parse(h.disk.readFileSync(path.join(h.hive, 'unity-memory-history.json'), 'utf8'));
  assert.deepEqual(saved[kind('G1')], [7]);
});

test('test runs are a kind per platform', () => {
  const { unityMemoryKind } = loadTs('src/main/unityMemory.ts');
  const settings = '  companyName: Studio\n  productName: WWR\n';
  assert.equal(unityMemoryKind(settings, undefined, ['-runTests', '-testPlatform', 'PlayMode']), 'Studio/WWR|test:PlayMode');
  assert.equal(unityMemoryKind(settings, 'A.B', ['-quit']), 'Studio/WWR|A.B');
});

test('runs with no history expect 5 GB, so a third waits for the 14 GB slice and its agent is told why', linuxOnly, async (t) => {
  const h = harness(t);
  const one = await h.start('a1', h.project('G1'));
  const two = await h.start('a2', h.project('G2'));
  const f = h.request('a3', h.project('G3'));
  const out = await h.broker.handle('a3', f);
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /unity memory: .*10\.0 GB.*5\.0 GB.*14 GB/);
  assert.equal(h.notes.length, 1);
  assert.match(h.notes[0].body, /unity memory:/);
  await h.exit(one);
  const three = h.broker.handle('a3', f);
  await h.waitRan(3);
  h.fio.children[2].emit('exit', 0, null);
  assert.equal((await three).status, 'done');
  await h.exit(two);
});

test('a run bigger than the slice starts when nothing else runs, and history beats the default', linuxOnly, async (t) => {
  const h = harness(t);
  const big = h.project('Big');
  const small = h.project('Small');
  h.history({ [kind('Big')]: [6, 30], [kind('Small')]: [1] });
  const run = await h.start('a1', big);
  const out = await h.broker.handle('a2', h.request('a2', small));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /30\.0 GB/);
  await h.exit(run);
});

test('a heavy run with no history expects 11 GB', linuxOnly, async (t) => {
  const h = harness(t);
  const run = await h.start('a1', h.project('G1'));
  const out = await h.broker.handle('a2', h.request('a2', h.project('G2'), { executeMethod: 'Tools.BuildWebGL' }));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /11\.0 GB/);
  await h.exit(run);
});

test('MemAvailable must cover the request, the reserve and what live runs have yet to claim', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: meminfo(16) });
  const run = await h.start('a1', h.project('G1'));
  const two = h.project('G2');
  const out = await h.broker.handle('a2', h.request('a2', two));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /unity memory: MemAvailable 16\.0 GB less 5\.0 GB/);
  h.cg.scopes.set(run.unit, sample(4.5));
  await h.broker.tick();
  const next = await h.start('a2', two);
  await h.exit(next);
  await h.exit(run);
});

test('a large request passed over by newer small ones gets the next memory', linuxOnly, async (t) => {
  const h = harness(t);
  const projects = ['G1', 'G2', 'G3', 'G4', 'G5'].map(h.project);
  h.history({ [kind('G2')]: [10], [kind('G1')]: [5], [kind('G3')]: [1], [kind('G4')]: [1], [kind('G5')]: [1] });
  const first = await h.start('a1', projects[0]);
  const large = h.request('a2', projects[1]);
  assert.equal((await h.broker.handle('a2', large)).status, 'deferred');
  for (const [agent, p] of [['a3', projects[2]], ['a4', projects[3]]]) await h.exit(await h.start(agent, p));
  const late = await h.broker.handle('a5', h.request('a5', projects[4]));
  assert.equal(late.status, 'deferred');
  assert.match(late.reason, /unity memory: held for r2/);
  await h.exit(first);
  const got = h.broker.handle('a2', large);
  await h.waitRan(4);
  h.fio.children[3].emit('exit', 0, null);
  assert.equal((await got).status, 'done');
});

test('nothing is held for a request while no run is live, so a busy desktop cannot stop the queue', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: meminfo(9), memorySettings: () => ({ maxPasses: 0 }) });
  h.history({ [kind('G1')]: [10], [kind('G2')]: [1] });
  const large = h.request('a1', h.project('G1'));
  assert.equal((await h.broker.handle('a1', large)).status, 'deferred');
  await h.exit(await h.start('a2', h.project('G2')));
});

test('an OOM kill in the run\'s scope is the reason, with the peak', linuxOnly, async (t) => {
  const h = harness(t);
  const run = await h.start('a1', h.project('G1'));
  h.cg.scopes.set(run.unit, sample(11, 14 * GiB, 1));
  await h.broker.tick();
  const result = await h.exit(run, 137);
  assert.match(result.reason, /ran out of its memory limit.*peak 14\.0 GB/);
});

test('a kill whose scope is already gone is read from the slice\'s counter', linuxOnly, async (t) => {
  const h = harness(t);
  const run = await h.start('a1', h.project('G1'));
  h.cg.state.sliceOom = 1;
  const result = await h.exit(run, 137);
  assert.match(result.reason, /ran out of its memory limit/);
});

test('a run adopted after a Camp restart counts with the expected memory owner.json holds', linuxOnly, async (t) => {
  const h = harness(t);
  const project = h.project('G1');
  h.history({ [kind('G1')]: [9] });
  const run = await h.start('a1', project);
  const owners = h.disk.readdirSync(path.join(h.hive, 'agents', 'a1', 'unity-results'));
  const owner = JSON.parse(h.disk.readFileSync(path.join(h.hive, 'agents', 'a1', 'unity-results', owners[0], 'owner.json'), 'utf8'));
  assert.deepEqual(owner.memory, { kind: kind('G1'), expectedGb: 9 });
  assert.equal(owner.scopeUnit, run.unit);
  const next = harness(t, {}, h);
  next.broker.restoreMemory('a1/old', owner);
  const out = await next.broker.handle('a2', next.request('a2', next.project('G2'), { executeMethod: 'Tools.BuildWebGL' }));
  assert.match(out.reason, /9\.0 GB/);
  await h.exit(run);
});

test('without systemd nothing waits on expected memory, and one warning says so', linuxOnly, async (t) => {
  const h = harness(t);
  h.cg.state.available = false;
  const runs = [await h.start('a1', h.project('G1')), await h.start('a2', h.project('G2')), await h.start('a3', h.project('G3'))];
  for (const r of runs) await h.exit(r);
  assert.equal(h.logs.filter((e) => e.kind === 'unity-memory-unavailable').length, 1);
  assert.deepEqual(h.cg.bounds, []);
});

test('the memory settings and the real cgroup reader reach the broker from the live config', () => {
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  const deps = unityBrokerConfigDeps(() => ({ unitySliceMemoryHighGb: 8, unitySliceMemoryMaxGb: 9, unitySliceSwapMaxGb: 1, unitySliceWeight: 30, unityExpectedGbDefault: 3, unityExpectedGbHeavy: 7, unityMemoryHistoryRuns: 4, unityMemoryMaxPasses: 1, unityGateWaitMinutes: 9 }));
  assert.deepEqual(deps.memorySettings(), { sliceHighGb: 8, sliceMaxGb: 9, sliceSwapGb: 1, sliceWeight: 30, expectedGb: 3, expectedHeavyGb: 7, historyRuns: 4, maxPasses: 1, gateWaitMinutes: 9 });
  assert.equal(typeof deps.unityCgroup.read, 'function');
});

test('the real reader parses cgroup v2 files and counts anon plus shmem as held', () => {
  const { realUnityCgroup } = loadTs('src/main/unityMemory.ts');
  const base = '/cg/user@1000.service';
  const files = {
    [`${base}/unity.slice/u.scope/memory.stat`]: `anon ${2 * GiB}\nfile ${9 * GiB}\nshmem ${GiB}\n`,
    [`${base}/unity.slice/u.scope/memory.peak`]: `${WEBGL_PEAK}\n`,
    [`${base}/unity.slice/u.scope/memory.events`]: 'low 0\nhigh 3\nmax 0\noom 1\noom_kill 2\n',
    [`${base}/unity.slice/memory.events`]: 'oom_kill 5\n'
  };
  const cg = realUnityCgroup((p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; }, () => base);
  assert.deepEqual(cg.read('u.scope'), { heldBytes: 3 * GiB, peakBytes: WEBGL_PEAK, oomKills: 2 });
  assert.equal(cg.read('gone.scope'), null);
  assert.equal(cg.sliceOomKills(), 5);
});

test('a merge gate run waits for memory like any other', linuxOnly, async (t) => {
  const h = harness(t);
  const one = await h.start('a1', h.project('G1'));
  const two = await h.start('a2', h.project('G2'));
  const out = await h.refuseGate(h.gateRequest(h.project('G3')));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /unity memory: .*14 GB/);
  await h.exit(one);
  await h.exit(two);
});

test('a running merge gate run counts against the slice', linuxOnly, async (t) => {
  const h = harness(t);
  const gate = await h.startGate(h.project('G1'));
  const one = await h.start('a1', h.project('G2'));
  const out = await h.refuse('a2', h.request('a2', h.project('G3')));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /10\.0 GB/);
  await h.exit(one);
  await h.exit(gate);
});

test('a merge gate waiting for memory holds it at once: a new agent run must fit beside it', linuxOnly, async (t) => {
  const h = harness(t);
  h.history({ [kind('Tiny')]: [1] });
  const one = await h.start('a1', h.project('G1'));
  const two = await h.start('a2', h.project('G2'));
  const gate = h.gateRequest(h.project('G3'));
  assert.equal((await h.refuseGate(gate)).status, 'deferred');
  await h.exit(two);
  const out = await h.refuse('a3', h.request('a3', h.project('G4')));
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, /5\.0 GB is held for the merge gate/);
  const small = await h.start('a4', h.project('Tiny'));
  const at = h.fio.children.length;
  const ran = h.broker.handlePreflight(gate);
  await h.waitRan(at + 1);
  h.fio.children[at].emit('exit', 0, null);
  await ran;
  await h.exit(small);
  await h.exit(one);
});

test('a merge gate that waits for something other than memory gives its hold up', linuxOnly, async (t) => {
  let max = 3;
  const h = harness(t, { maxConcurrent: () => max });
  const one = await h.start('a1', h.project('G1'));
  const two = await h.start('a2', h.project('G2'));
  const gate = h.gateRequest(h.project('G3'));
  assert.match((await h.refuseGate(gate)).reason, /unity memory/);
  await h.exit(two);
  max = 1;
  assert.doesNotMatch((await h.refuseGate(gate)).reason, /unity memory/);
  max = 3;
  await h.exit(await h.start('a3', h.project('G4')));
  await h.exit(one);
});

test('a passed-over agent request that waits for something else no longer holds newer ones', linuxOnly, async (t) => {
  let max = 3;
  const h = harness(t, { maxConcurrent: () => max, memorySettings: () => ({ maxPasses: 0 }) });
  h.history({ [kind('Big')]: [10], [kind('G1')]: [5], [kind('Tiny')]: [1] });
  const one = await h.start('a1', h.project('G1'));
  const large = h.request('a2', h.project('Big'));
  assert.match((await h.refuse('a2', large)).reason, /unity memory/);
  max = 1;
  assert.doesNotMatch((await h.refuse('a2', large)).reason, /unity memory/);
  max = 3;
  await h.exit(await h.start('a3', h.project('Tiny')));
  await h.exit(one);
});

test('a heavy run alone needs its expected memory, not that plus the reserve', linuxOnly, async (t) => {
  const h = harness(t, { readMeminfo: meminfo(12) });
  await h.exit(await h.start('a1', h.project('G1'), { executeMethod: 'Tools.BuildWebGL' }));
});

test('adoption at boot counts the run, and its end frees the memory', linuxOnly, async (t) => {
  const h = harness(t);
  const left = leftRunning(h, h.project('Left'), { kind: kind('Left'), expectedGb: 11 });
  await h.broker.tick();
  const f = h.request('a1', h.project('G1'));
  const out = await h.refuse('a1', f);
  assert.match(out.reason, /unity memory: live runs expect 11\.0 GB/);
  h.cg.scopes.set('left.scope', sample(12));
  await h.broker.tick();
  h.cg.scopes.delete('left.scope');
  const result = await left.exit(0);
  assert.equal(result.heldPeakGb, 12);
  assert.deepEqual(h.saved()[kind('Left')], [12]);
  await h.waitRan(1); // the same tick started the queued request once the memory was free
  h.fio.children[0].emit('exit', 0, null);
});

test('an adopted run sampled low never sets what its kind expects', linuxOnly, async (t) => {
  const h = harness(t);
  const left = leftRunning(h, h.project('Left'), { kind: kind('Left'), expectedGb: 11 });
  h.cg.scopes.set('left.scope', sample(1.2));
  await h.broker.tick();
  const result = await left.exit(0);
  assert.equal(result.ok, true);
  assert.equal(result.heldPeakGb, 1.2);
  assert.equal(h.disk.existsSync(path.join(h.hive, 'unity-memory-history.json')), false);
});

test('an OOM kill remembers what the run held or was admitted with, never memory.peak', linuxOnly, async (t) => {
  const h = harness(t);
  for (const [name, held, want] of [['Over', 8, 8], ['Under', 3, 5]]) {
    const run = await h.start('a1', h.project(name));
    h.cg.scopes.set(run.unit, sample(held, 14 * GiB, 1));
    await h.broker.tick();
    await h.exit(run, 137);
    assert.deepEqual(h.saved()[kind(name)], [want]);
  }
});

// Card task-20261228055159-528: a merge gate held past unityGateWaitMinutes stops the live agent run that frees its
// memory. GateRig: G1 holds 10.6 GB (grookey's opening-397-stills, 12-26) and the gate expects 6.6 GB, over 14.
const MIN = 60_000;
const RIG_START_MS = Date.parse('2026-12-21T05:00:00Z');
const STOPPED = /stopped for the merge gate, retry queued/;

function gateRig(t, deps = {}, { history = {}, shared = null } = {}) {
  const clock = { now: RIG_START_MS };
  const h = harness(t, { now: () => clock.now, agentCooldownSec: () => 0, maxConcurrent: () => 6, ...deps }, shared);
  h.history({ [kind('Gate', 'ReleaseCompileCheck.Run')]: [6.6], [kind('G1')]: [10.6], ...history });
  const gate = () => h.gateRequest(h.project('Gate'));
  /** The gate is refused for memory, then asked again after minutes more. */
  const holdGate = async (f, minutes) => {
    assert.match((await h.refuseGate(f)).reason, /unity memory/);
    clock.now += minutes * MIN;
    return h.refuseGate(f);
  };
  const killed = (run) => h.fio.kills.some((k) => Math.abs(k.pid) === run.child.pid);
  const die = async (run, code = null, signal = 'SIGKILL') => {
    assert.equal(killed(run), true, 'the gate stopped this run');
    run.child.emit('exit', code, signal);
    return run.outcome;
  };
  /** Starts a queued request through the given call; resolves once its Unity is spawned. */
  const spawned = async (submit) => {
    const at = h.fio.children.length;
    const outcome = submit();
    await h.waitRan(at + 1);
    return { outcome, child: h.fio.children[at] };
  };
  const runGate = (f) => spawned(() => h.broker.handlePreflight(f));
  const dir = (agent, ...rest) => path.join(h.hive, 'agents', agent, 'unity-requests', ...rest);
  const listed = (p) => { try { return h.disk.readdirSync(p).filter((f) => f.endsWith('.json')); } catch { return []; } };
  const queued = (agent) => listed(dir(agent));
  const preempts = () => h.logs.filter((e) => e.kind === 'unity-gate-preempt');
  const resultsDirOf = (run) => path.dirname(run.child.args[run.child.args.indexOf('-logFile') + 1]);
  return { ...h, clock, gate, holdGate, killed, die, spawned, runGate, dir, listed, queued, preempts, resultsDirOf };
}

test('a merge gate that has waited under the setting stops no run', linuxOnly, async (t) => {
  const h = gateRig(t);
  const run = await h.start('a1', h.project('G1'));
  await h.holdGate(h.gate(), 4);
  assert.equal(h.killed(run), false);
  assert.equal(h.preempts().length, 0);
  await h.exit(run);
});

test('a merge gate held past the setting stops the live agent run and starts', linuxOnly, async (t) => {
  const h = gateRig(t);
  const run = await h.start('a1', h.project('G1'));
  const gate = h.gate();
  await h.holdGate(gate, 6);
  assert.equal(h.killed(run), true);
  assert.equal(h.preempts().length, 1);
  assert.match(JSON.stringify(h.preempts()[0]), /pf-\d+/);
  assert.match(JSON.stringify(h.preempts()[0]), /a1\/r\d+|"r\d+"/);
  assert.equal(h.preempts()[0].waitedMin, 6);
  const out = await h.die(run);
  assert.equal(out.status, 'deferred');
  assert.match(out.reason, STOPPED);
  const ran = await h.runGate(gate);
  ran.child.emit('exit', 0, null);
  await ran.outcome;
});

test('a gate keeps its wait start across a wait for something else', linuxOnly, async (t) => {
  let max = 6;
  const h = gateRig(t, { maxConcurrent: () => max });
  const run = await h.start('a1', h.project('G1'));
  const gate = h.gate();
  await h.refuseGate(gate);
  h.clock.now += 3 * MIN;
  max = 1;
  assert.doesNotMatch((await h.refuseGate(gate)).reason, /unity memory/);
  h.clock.now += 3 * MIN;
  max = 6;
  await h.refuseGate(gate);
  assert.equal(h.killed(run), true);
  await h.die(run);
});

test('a gate past the setting stops nothing while it waits for something other than memory', linuxOnly, async (t) => {
  let max = 6;
  const h = gateRig(t, { maxConcurrent: () => max });
  const run = await h.start('a1', h.project('G1'));
  const gate = h.gate();
  await h.refuseGate(gate);
  h.clock.now += 6 * MIN;
  max = 1;
  assert.doesNotMatch((await h.refuseGate(gate)).reason, /unity memory/);
  assert.equal(h.killed(run), false);
  max = 6;
  await h.refuseGate(gate);
  assert.equal(h.killed(run), true, 'the same wait stops it once memory is the reason again');
  await h.die(run);
});

test('a gate request that left the queue leaves no wait start behind', linuxOnly, async (t) => {
  const h = gateRig(t);
  const first = await h.start('a1', h.project('G1'));
  const gate = h.gate();
  await h.refuseGate(gate);
  const body = h.disk.readFileSync(gate, 'utf8');
  h.disk.writeFileSync(gate, JSON.stringify({ project: '/fake/nowhere', args: ['-quit'] }));
  assert.equal((await h.refuseGate(gate)).status, 'done', 'rejected');
  h.clock.now += 6 * MIN;
  h.disk.writeFileSync(gate, body);
  await h.refuseGate(gate);
  assert.equal(h.killed(first), false, 'a new request starts its own wait');
  h.clock.now += 6 * MIN;
  await h.refuseGate(gate);
  assert.equal(h.killed(first), true);
  await h.die(first);
});

test('a gate wait setting out of bounds means five minutes', linuxOnly, async (t) => {
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  assert.equal(unityBrokerConfigDeps(() => ({ unityGateWaitMinutes: 9 })).memorySettings().gateWaitMinutes, 9);
  for (const [set, under, over] of [[0, 4, 2], [41, 4, 2], ['9', 4, 2], [-1, 4, 2], [10, 9, 2], [1, 0.5, 1]]) {
    await t.test(`${JSON.stringify(set)}`, async (s) => {
      const h = gateRig(s, { memorySettings: () => ({ gateWaitMinutes: set }) });
      const run = await h.start('a1', h.project('G1'));
      const gate = h.gate();
      await h.holdGate(gate, under);
      assert.equal(h.killed(run), false, `no stop at ${under} min`);
      h.clock.now += over * MIN;
      await h.refuseGate(gate);
      assert.equal(h.killed(run), true, `stopped at ${under + over} min`);
      await h.die(run);
    });
  }
});

test('a second tick while a stopped run dies stops nothing else', linuxOnly, async (t) => {
  const h = gateRig(t, {}, { history: { [kind('A')]: [4], [kind('B')]: [8] } });
  const older = await h.start('a1', h.project('A'));
  h.clock.now += MIN;
  const newer = await h.start('a2', h.project('B'));
  const gate = h.gate();
  await h.holdGate(gate, 6);
  await h.refuseGate(gate);
  await h.refuseGate(gate);
  assert.equal(h.killed(newer), true);
  assert.equal(h.killed(older), false);
  assert.equal(h.preempts().length, 1);
  await h.die(newer);
  await h.exit(older);
});

test('a marked run that finishes first reports its success', linuxOnly, async (t) => {
  const h = gateRig(t);
  const run = await h.start('a1', h.project('G1'));
  await h.holdGate(h.gate(), 6);
  assert.equal(h.killed(run), true);
  const out = await h.die(run, 0, null);
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true);
  assert.deepEqual(h.queued('a1'), []);
  assert.equal(h.listed(h.dir('a1', '.done')).length, 1);
});

test('a marked run that fails by itself is not requeued', linuxOnly, async (t) => {
  const h = gateRig(t);
  const run = await h.start('a1', h.project('G1'));
  await h.holdGate(h.gate(), 6);
  assert.equal(h.killed(run), true);
  const out = await h.die(run, 1, null);
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, false);
  assert.doesNotMatch(out.result.reason, /merge gate/);
  assert.deepEqual(h.queued('a1'), []);
  assert.equal(h.listed(h.dir('a1', '.failed')).length, 1);
});

test('a stopped run whose card or request is gone is not requeued', linuxOnly, async (t) => {
  for (const [name, change] of [
    ['card closed', (card) => { card.status = 'done'; }],
    ['card reassigned', (card) => { card.assignee = 'a2'; }],
    ['request withdrawn', (card, h) => { for (const f of h.listed(h.dir('a1', '.running'))) h.disk.unlinkSync(h.dir('a1', '.running', f)); }]
  ]) {
    await t.test(name, async (s) => {
      const card = { id: 'task-1', status: 'blocked', openBrokerRequest: true, assignee: 'a1' };
      const h = gateRig(s, { card: () => card });
      const run = await h.start('a1', h.project('G1'), { cardId: card.id });
      await h.holdGate(h.gate(), 6);
      assert.equal(h.killed(run), true);
      change(card, h);
      const out = await h.die(run);
      assert.equal(out.status, 'done');
      assert.equal(out.result.ok, false);
      assert.match(out.result.reason, /stopped for the merge gate, not requeued/);
      assert.deepEqual(h.queued('a1'), []);
    });
  }
});

test('a stopped run gets no result and its request returns to the queue', linuxOnly, async (t) => {
  const h = gateRig(t);
  const run = await h.start('a1', h.project('G1'));
  const results = h.resultsDirOf(run);
  await h.holdGate(h.gate(), 6);
  await h.die(run);
  assert.equal(h.queued('a1').length, 1);
  assert.deepEqual(h.listed(h.dir('a1', '.running')), []);
  assert.deepEqual(h.listed(h.dir('a1', '.done')), []);
  assert.deepEqual(h.listed(h.dir('a1', '.failed')), []);
  assert.equal(h.disk.existsSync(path.join(results, 'result.json')), false);
  assert.equal(h.logs.filter((e) => e.kind === 'unity-run').length, 0);
});

test('a stopped run keeps its card waiting and delivers the rerun result', linuxOnly, async (t) => {
  const card = { id: 'task-1', status: 'blocked', openBrokerRequest: true, assignee: 'a1' };
  const jobs = [];
  const sent = [];
  const h = gateRig(t, {
    card: () => card,
    jobStarted: () => true,
    jobResult: (agentId, cardId, entry, move) => { jobs.push({ agentId, cardId, ok: entry.ok, move }); return 'moved'; },
    notify: (id, subject, body, opts) => sent.push({ id, text: `${subject}\n${body}`, opts })
  });
  const run = await h.start('a1', h.project('G1'), { cardId: card.id });
  const gate = h.gate();
  await h.holdGate(gate, 6);
  await h.die(run);
  assert.equal(jobs.length, 0);
  const told = sent.filter((n) => STOPPED.test(n.text));
  assert.equal(told.length, 1);
  assert.equal(told[0].id, 'a1');
  assert.equal(told[0].opts?.progress, true);
  const ran = await h.runGate(gate);
  ran.child.emit('exit', 0, null);
  await ran.outcome;
  const again = await h.spawned(() => h.broker.tick());
  again.child.emit('exit', 0, null);
  while (!jobs.length) await new Promise((r) => setImmediate(r));
  assert.deepEqual(jobs, [{ agentId: 'a1', cardId: card.id, ok: true, move: true }]);
});

test('a Camp restart during a stop reports the run and after requeue runs it', linuxOnly, async (t) => {
  await t.test('before the run ends', async (s) => {
    const h = gateRig(s);
    const run = await h.start('a1', h.project('G1'));
    await h.holdGate(h.gate(), 6);
    assert.equal(h.killed(run), true);
    const next = gateRig(s, {}, { shared: h });
    next.broker.recovered = false;
    await next.broker.tick();
    assert.equal(next.listed(next.dir('a1', '.failed')).length, 1);
    assert.deepEqual(next.listed(next.dir('a1', '.running')), []);
  });
  await t.test('after the requeue', async (s) => {
    const h = gateRig(s);
    const run = await h.start('a1', h.project('G1'));
    await h.holdGate(h.gate(), 6);
    await h.die(run);
    for (const f of h.listed(path.join(h.hive, 'unity-preflight', 'requests'))) h.disk.unlinkSync(path.join(h.hive, 'unity-preflight', 'requests', f));
    const next = gateRig(s, {}, { shared: h });
    next.broker.recovered = false;
    const again = await next.spawned(() => next.broker.tick());
    again.child.emit('exit', 0, null);
    while (!next.listed(next.dir('a1', '.done')).length) await new Promise((r) => setImmediate(r));
  });
});

test('a stopped run is requeued ahead of older agent requests', linuxOnly, async (t) => {
  const h = gateRig(t);
  const older = h.request('a2', h.project('G2'));
  h.clock.now += MIN;
  const run = await h.start('a1', h.project('G1'));
  const gate = h.gate();
  await h.holdGate(gate, 6);
  await h.die(run);
  const ran = await h.runGate(gate);
  ran.child.emit('exit', 0, null);
  await ran.outcome;
  const next = await h.spawned(() => h.broker.tick());
  assert.match(h.resultsDirOf(next), /agents[\\/]a1[\\/]/);
  assert.equal(h.disk.existsSync(older), true);
  next.child.emit('exit', 0, null);
});

/** Stops a1's run for one gate, lets that gate through, and returns the run once it has started again. */
async function stoppedAndRerunning(h, run) {
  const gate = h.gate();
  await h.holdGate(gate, 6);
  await h.die(run);
  const ran = await h.runGate(gate);
  ran.child.emit('exit', 0, null);
  await ran.outcome;
  return h.spawned(() => h.broker.tick());
}

test('a requeued run is not held behind an older request its first start and the gate passed over', linuxOnly, async (t) => {
  const h = gateRig(t, {}, { history: { [kind('Older')]: [13.5], [kind('Tiny')]: [1] } });
  const tiny = await h.start('a2', h.project('Tiny')); // stays live: with nothing live nobody is held
  const older = h.request('a3', h.project('Older'));
  assert.match((await h.refuse('a3', older)).reason, /unity memory/);
  const again = await stoppedAndRerunning(h, await h.start('a1', h.project('G1')));
  assert.ok(again.child.args.join(' ').includes('G1'), 'the stopped run started again, not the older request');
  assert.equal(h.queued('a3').length, 1);
  again.child.emit('exit', 0, null);
  await again.outcome;
  await h.exit(tiny);
});

test('a run is stopped for the gate at most once', linuxOnly, async (t) => {
  const h = gateRig(t);
  const again = await stoppedAndRerunning(h, await h.start('a1', h.project('G1')));
  await h.holdGate(h.gate(), 30);
  assert.equal(h.killed(again), false);
  assert.equal(h.preempts().length, 1);
  again.child.emit('exit', 0, null);
});

test('a later request with a stopped runs name is queued and stoppable as any other', linuxOnly, async (t) => {
  const h = gateRig(t);
  const again = await stoppedAndRerunning(h, await h.start('a1', h.project('G1')));
  again.child.emit('exit', 0, null);
  while (!h.listed(h.dir('a1', '.done')).length) await new Promise((r) => setImmediate(r));
  const [name] = h.listed(h.dir('a1', '.done'));
  const f = h.dir('a1', name);
  h.disk.writeFileSync(f, JSON.stringify({ project: h.project('G1'), args: ['-quit'], executeMethod: 'Tools.Run' }));
  const later = await h.spawned(() => h.broker.handle('a1', f));
  await h.holdGate(h.gate(), 6);
  assert.equal(h.killed(later), true);
  await h.die(later);
});

test('a run stopped while seeding starts no Unity and runs later', linuxOnly, async (t) => {
  let release = null;
  let displays = 0;
  const display = { display: 42, socket: '/nonexistent/X42', stop: async () => {} };
  const h = gateRig(t, {
    startDisplay: () => (displays++ ? Promise.resolve(display) : new Promise((r) => { release = () => r(display); }))
  });
  const outcome = h.broker.handle('a1', h.request('a1', h.project('G1')));
  while (!release) await new Promise((r) => setImmediate(r));
  const gate = h.gate();
  await h.holdGate(gate, 6);
  assert.equal(h.preempts().length, 1);
  release();
  const out = await outcome;
  assert.match(out.reason, STOPPED);
  assert.equal(h.fio.children.length, 0);
  assert.equal(h.queued('a1').length, 1);
  const ran = await h.runGate(gate);
  ran.child.emit('exit', 0, null);
  await ran.outcome;
  const again = await h.spawned(() => h.broker.tick());
  again.child.emit('exit', 0, null);
});

test('a stopped run is not held by its agent cooldown', linuxOnly, async (t) => {
  const h = gateRig(t, { agentCooldownSec: () => 3600 });
  const again = await stoppedAndRerunning(h, await h.start('a1', h.project('G1')));
  again.child.emit('exit', 0, null);
});

test('a stopped capture run uses no capture look', linuxOnly, async (t) => {
  const h = gateRig(t);
  const finished = [];
  const real = h.broker.captures.finished.bind(h.broker.captures);
  h.broker.captures.finished = (dir, ok, outputs) => { finished.push({ dir, ok, outputs }); real(dir, ok, outputs); };
  const run = await h.start('a1', h.project('G1'));
  const results = h.resultsDirOf(run);
  await h.holdGate(h.gate(), 6);
  h.disk.writeFileSync(path.join(results, 'half.png'), 'png');
  await h.die(run);
  assert.deepEqual(finished.filter((f) => f.dir === results), [{ dir: results, ok: false, outputs: [] }]);
});

test('a rerun after a stop writes to a new results folder', linuxOnly, async (t) => {
  const h = gateRig(t);
  const run = await h.start('a1', h.project('G1'));
  const results = h.resultsDirOf(run);
  const again = await stoppedAndRerunning(h, run);
  assert.notEqual(h.resultsDirOf(again), results);
  again.child.emit('exit', 0, null);
});

test('adopted and gate runs are never stopped', linuxOnly, async (t) => {
  await t.test('a gate run', async (s) => {
    const h = gateRig(s, {}, { history: { [kind('G1', 'ReleaseCompileCheck.Run')]: [10.6] } });
    const live = await h.startGate(h.project('G1'));
    await h.holdGate(h.gate(), 30);
    assert.equal(h.killed(live), false);
    assert.equal(h.preempts().length, 0);
    await h.exit(live);
  });
  await t.test('an adopted run is not counted on to free memory', async (s) => {
    const h = gateRig(s, {}, { history: { [kind('A')]: [3] } });
    h.broker.memory.restore('a2/adopted', { memory: { kind: null, expectedGb: 8 } });
    const run = await h.start('a1', h.project('A'));
    await h.holdGate(h.gate(), 30);
    assert.equal(h.killed(run), false, 'stopping it alone frees too little');
    assert.equal(h.preempts().length, 0);
    await h.exit(run);
  });
});

test('the gate stops the fewest newest runs that free enough, or none', linuxOnly, async (t) => {
  // Two live runs at most: the machine holds three Unity instances and the gate is one.
  const stoppedOf = async (s, sizes, gateGb = 6.6) => {
    const history = Object.fromEntries(sizes.map((gb, i) => [kind(`R${i}`), [gb]]));
    const h = gateRig(s, {}, { history: { ...history, [kind('Gate', 'ReleaseCompileCheck.Run')]: [gateGb] } });
    const runs = [];
    for (const i of sizes.keys()) {
      runs.push(await h.start(`a${i + 1}`, h.project(`R${i}`)));
      h.clock.now += MIN;
    }
    await h.holdGate(h.gate(), 6);
    const stopped = runs.map(h.killed);
    for (const [i, run] of runs.entries()) await (stopped[i] ? h.die(run) : h.exit(run));
    return stopped;
  };
  await t.test('one older run that frees enough, not the newer small one', async (s) => {
    assert.deepEqual(await stoppedOf(s, [8, 3]), [true, false]);
  });
  await t.test('newest until enough', async (s) => {
    assert.deepEqual(await stoppedOf(s, [4, 4], 11), [true, true]);
  });
  await t.test('none when stopping all is not enough', async (s) => {
    let free = 64;
    const h = gateRig(s, { readMeminfo: () => meminfo(free)() });
    const run = await h.start('a1', h.project('G1'));
    free = 9;
    await h.holdGate(h.gate(), 30);
    assert.equal(h.killed(run), false);
    await h.exit(run);
  });
});

/** r1 stopped for the gate and rerun (its folder is r1-2), then a new Camp over the same hive. */
async function restartedOnRerun(t) {
  const h = gateRig(t);
  const run = await h.start('a1', h.project('G1'));
  const gate = h.gate();
  await h.holdGate(gate, 6);
  await h.die(run);
  const ran = await h.runGate(gate);
  ran.child.emit('exit', 0, null);
  await ran.outcome;
  const [queued] = h.queued('a1');
  const rerun = await h.spawned(() => h.broker.handle('a1', h.dir('a1', queued)));
  const resultsDir = h.resultsDirOf(rerun);
  assert.equal(path.basename(resultsDir), 'r1-2');
  const next = gateRig(t, {}, { shared: { disk: h.disk, cg: h.cg } });
  next.broker.recovered = false;
  return { next, resultsDir, request: h.dir('a1', '.running', queued) };
}

test('a rerun of a stopped run is adopted after a Camp restart', linuxOnly, async (t) => {
  const { next, resultsDir, request } = await restartedOnRerun(t);
  next.disk.mkdirSync('/proc/4242', { recursive: true });
  next.disk.writeFileSync('/proc/4242/cmdline', ['unity', '-logFile', path.join(resultsDir, 'unity.log'), ''].join('\0'));
  next.disk.writeFileSync('/proc/4242/stat', '4242 (unity) S 1 4242 4242 0');
  setBrokerOs({ fs: next.disk, kill: () => {} });
  await next.broker.tick();
  assert.deepEqual(next.logs.filter((e) => e.kind === 'unity-orphan-reaped'), []);
  assert.deepEqual(next.logs.filter((e) => e.kind === 'unity-run-adopted').map((e) => e.reqId), ['r1']);
  assert.equal(next.disk.existsSync(request), true);
});

test('a rerun that ended while Camp was down is reported from its own folder', linuxOnly, async (t) => {
  const { next, resultsDir, request } = await restartedOnRerun(t);
  next.disk.writeFileSync(path.join(resultsDir, 'unity.log'), 'Application will exit with return code 0\n');
  let open = ''; // the fake disk reads nothing by descriptor, and the exit code is read from the log's tail
  next.disk.openSync = (p) => { open = p; return 99; };
  next.disk.readSync = (_fd, buf, at, len, pos) => Buffer.from(next.disk.readFileSync(open)).copy(buf, at, pos, pos + len);
  await next.broker.tick();
  const result = JSON.parse(next.disk.readFileSync(path.join(resultsDir, 'result.json'), 'utf8'));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(next.disk.existsSync(request), false);
});

// The 21:36 merge check: 8 GB free of 47 GB, a run peaking at 5.2 GB, earlyoom killing under 12%.
test('a run that would push itself under the earlyoom line does not start', linuxOnly, async (t) => {
  let freeGb = 8;
  const h = harness(t, {
    readMeminfo: () => `MemTotal: 49026304 kB\nMemAvailable: ${Math.round(freeGb * 1024 * 1024)} kB\n`,
    earlyoomArgs: () => '/usr/bin/earlyoom -r 3600 -m 12,9 -s 100,100 --prefer Unity'.split(' '),
    memorySettings: () => ({ expectedGb: 5.2 })
  });
  const project = h.project('G1');
  const refused = await h.refuseGate(h.gateRequest(project));
  assert.match(refused.reason, /unity memory: MemAvailable 8\.0 GB is under the 10\.8 GB this run needs \(5\.2 GB expected, low-memory guard at 5\.6 GB\)/);
  freeGb = 11;
  const run = await h.startGate(project);
  await h.exit(run);
});
