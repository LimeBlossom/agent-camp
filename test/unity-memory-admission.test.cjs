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
  const deps = unityBrokerConfigDeps(() => ({ unitySliceMemoryHighGb: 8, unitySliceMemoryMaxGb: 9, unitySliceSwapMaxGb: 1, unitySliceWeight: 30, unityExpectedGbDefault: 3, unityExpectedGbHeavy: 7, unityMemoryHistoryRuns: 4, unityMemoryMaxPasses: 1 }));
  assert.deepEqual(deps.memorySettings(), { sliceHighGb: 8, sliceMaxGb: 9, sliceSwapGb: 1, sliceWeight: 30, expectedGb: 3, expectedHeavyGb: 7, historyRuns: 4, maxPasses: 1 });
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
