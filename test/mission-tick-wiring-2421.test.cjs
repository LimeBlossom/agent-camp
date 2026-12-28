'use strict';

// Card 2421: runs the shipped mission timers and the standup kick-off from index.ts with
// stubs, so the wiring is exercised rather than matched as text.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const ROOT = path.join(__dirname, '..');
const source = indexSource();
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);

function fnJs(name) {
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(node, `production ${name} must exist`);
  return ts.transpileModule(node.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

const flush = () => new Promise((r) => setImmediate(r));

function missionContext(missions) {
  const calls = { stamps: [], writes: [], channels: [], sent: [], standups: [], errors: [], timeouts: [], intervals: [] };
  const context = vm.createContext({
    missionTimers: new Map(),
    clearMissionTimers() {},
    readConfig: () => ({ missions }),
    writeConfig: (patch) => { calls.writes.push(patch); return {}; },
    stampMissionFired: (id, at) => { calls.stamps.push([id, at]); },
    normalizeWeekly: () => null,
    weeklyDelayMs: () => null,
    armHeartbeat() {},
    hive: { enabled: () => true, send: (msg) => { calls.sent.push(msg); } },
    OPS_STANDUP_MISSION: { id: 'ops-standup' },
    SKILL_REVIEW_MISSION: { id: 'skill-review' },
    sendOpsStandup: (m) => { calls.standups.push(m.id); },
    emitContextTrigger() {},
    contextRule() { return {}; },
    liveWebContents: () => ({ send: (channel) => { calls.channels.push(channel); } }),
    godActionableInboxCount: () => 0,
    isFloorQuiet: () => false,
    looksStuck: () => false,
    reengageGod() {},
    buildHeartbeatDigest: () => '',
    setTimeout: (fn) => { calls.timeouts.push(fn); return calls.timeouts.length; },
    setInterval: (fn) => { calls.intervals.push(fn); return calls.intervals.length; },
    clearTimeout() {},
    clearInterval() {},
    console: { log() {}, warn() {}, error: (...a) => { calls.errors.push(a.map(String).join(' ')); } }
  });
  return { context, calls };
}

const dispatchMission = { id: 'm1', label: 'One', intervalMs: 3_600_000, to: 'god', body: 'b', enabled: true, lastFiredAt: 0 };

test('a mission fire stamps lastFiredAt without a settings write', () => {
  const { context, calls } = missionContext([dispatchMission]);
  vm.runInContext(fnJs('syncMissions'), context);
  context.syncMissions();
  assert.equal(calls.timeouts.length, 1, 'one mission armed');
  calls.timeouts[0]();
  assert.deepEqual(calls.errors, [], 'the fire must complete without a swallowed error');
  assert.equal(calls.sent.length, 1, 'the mission still dispatches');
  assert.deepEqual(calls.writes, [], 'writeConfig announces a settings save (pool pass, watcher reload): not for a stamp');
  assert.equal(calls.stamps.length, 1);
  assert.equal(calls.stamps[0][0], 'm1');
  assert.equal(typeof calls.stamps[0][1], 'number');
  assert.ok(calls.channels.includes('missions:updated'), 'the schedules panel still refreshes its last-fired time');
});

test('the steady interval after the first fire stamps the same way', () => {
  const { context, calls } = missionContext([dispatchMission]);
  vm.runInContext(fnJs('syncMissions'), context);
  context.syncMissions();
  calls.timeouts[0]();
  assert.equal(calls.intervals.length, 1, 'the first fire settles into an interval');
  calls.intervals[0]();
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(calls.writes, []);
  assert.equal(calls.stamps.length, 2);
});

test('the heartbeat beat stamps without a settings write', () => {
  const { context, calls } = missionContext([]);
  vm.runInContext(fnJs('armHeartbeat'), context);
  context.armHeartbeat({ id: 'heartbeat', intervalMs: 120_000, lastFiredAt: 0, kind: 'heartbeat' });
  assert.equal(calls.timeouts.length, 1);
  calls.timeouts[0]();
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(calls.writes, []);
  assert.equal(calls.stamps.length, 1);
  assert.equal(calls.stamps[0][0], 'heartbeat');
});

const ranOnMain = (name) => () => { throw new Error(`${name} ran on Camp's main thread`); };

function standupContext(scan) {
  const calls = { scans: [], logged: [], withArgs: [], errors: [] };
  const context = vm.createContext({
    readConfig: () => ({ registeredRepos: ['/fx/vault'] }),
    hiveScratchRoot: () => '/fx/ws/.hive-scratch',
    homedir: () => '/fx/home',
    strayWatchDirs: () => ['/fx/ws', '/fx/ws/GameDev'],
    join: path.join,
    __dirname: '/fx/app/out/main',
    statSync: () => ({ birthtimeMs: 1 }),
    existsSync: () => true,
    hive: {
      root: () => '/fx/hive',
      registry: () => ({ godId: 'god', agents: { a1: { name: 'Alpha', cwd: '/fx/ws/.hive-scratch/a1' } } }),
      tasks: ranOnMain('hive.tasks (the 11 MB ledger parse)'),
      appendLog: (row) => { calls.logged.push(row); }
    },
    scanLeftovers: ranOnMain('scanLeftovers'),
    findProjects: ranOnMain('findProjects'),
    scanStrayFiles: ranOnMain('scanStrayFiles'),
    vaultCitedScratchPaths: ranOnMain('vaultCitedScratchPaths'),
    reclaimUnityCaches: ranOnMain('reclaimUnityCaches'),
    runReclaim: ranOnMain('runReclaim'),
    runScratchHolding: ranOnMain('runScratchHolding'),
    runStandupScanOffMain: (input, log, opts) => { calls.scans.push({ input, opts }); return scan(log); },
    sendOpsStandupWith: (...args) => { calls.withArgs.push(args); },
    STRAY_BASELINE_FILE: 'stray-baseline.json',
    SCRATCH_SCAN_DEPTH: 5,
    console: { log() {}, warn() {}, error: (...a) => { calls.errors.push(a.map(String).join(' ')); } }
  });
  vm.runInContext(fnJs('sendOpsStandup'), context);
  return { context, calls };
}

const standup = { id: 'ops-standup', label: 'Hourly ops standup', intervalMs: 3_600_000, to: 'god', body: 'b', enabled: true };

test('the standup hands its scan to the off-main child and sends what comes back', async () => {
  const row = { kind: 'scratch-held', from: '/fx/ws/.hive-scratch/a1/old', to: '/fx/ws/.hive-scratch/.holding/x' };
  const { context, calls } = standupContext((log) => { log(row); return Promise.resolve({ leftovers: 'LEFT', cleanup: true, head: 'HEAD' }); });
  context.sendOpsStandup(standup);
  await flush(); await flush();
  assert.equal(calls.scans.length, 1, 'exactly one off-main scan per standup');
  const { input, opts } = calls.scans[0];
  assert.equal(input.hiveRoot, '/fx/hive');
  assert.deepEqual(input.registeredRepos, ['/fx/vault']);
  assert.equal(input.scratchRoot, '/fx/ws/.hive-scratch');
  assert.equal(input.home, '/fx/home');
  assert.deepEqual(input.strayDirs, ['/fx/ws', '/fx/ws/GameDev']);
  assert.equal(opts.script, path.join('/fx/app/out/main', 'standupScanChild.js'), 'the child is the standupScanChild build entry');
  assert.deepEqual(calls.logged, [row], 'the child\'s log rows land in the hive log through main');
  assert.equal(calls.withArgs.length, 1);
  const [m, leftovers, cleanup, head] = calls.withArgs[0];
  assert.equal(m.id, 'ops-standup');
  assert.equal(leftovers, 'LEFT');
  assert.equal(cleanup, true);
  assert.equal(head, 'HEAD');
});

test('a failed off-main scan still sends the standup, without the section', async () => {
  const { context, calls } = standupContext(() => Promise.reject(new Error('child exited 1')));
  context.sendOpsStandup(standup);
  await flush(); await flush();
  assert.equal(calls.withArgs.length, 1, 'the standup goes out when the scan fails');
  const [, leftovers, cleanup, head] = calls.withArgs[0];
  assert.equal(leftovers, null);
  assert.equal(cleanup, false);
  assert.equal(head, null);
});

test('a killed scan is handed to the standup as its own argument', async () => {
  const { context, calls } = standupContext(() => Promise.resolve({ leftovers: null, cleanup: false, head: 'HEAD', killed: 'KILLED' }));
  context.sendOpsStandup(standup);
  await flush(); await flush();
  assert.deepEqual(calls.withArgs.map((args) => args.slice(1)), [[null, false, 'HEAD', 'KILLED']]);
});

test('a killed scan reaches the Boss on an unchanged floor, and so does an identical kill an hour later', () => {
  const { runOpsStandup, standupProblems, standupSweepDeps } = loadTs('src/main/standupGate.ts');
  const { killedProblem } = loadTs('src/main/standupScan.ts');
  const kv = new Map();
  const sent = [];
  const logged = [];
  const context = vm.createContext({
    runOpsStandup, standupProblems, standupSweepDeps,
    lastDoneToBossTimes: () => new Map(),
    STANDUP_DONE_LOG_ROWS: 10,
    STANDUP_MARK_KV_KEY: 'mark',
    SYSTEM_SENDERS: new Set(['scheduler']),
    persist: { getKv: (k) => kv.get(k), setKv: (k, v) => { kv.set(k, v); } },
    engineWindows: () => ({}),
    exhaustedEngines: () => ({}),
    liveTimings: () => ({ stallAfterMs: 1_800_000 }),
    unityBroker: { activeRuns: () => [] },
    hive: {
      registry: () => ({ godId: 'god' }),
      logTail: () => [],
      tasks: () => ({ tasks: [] }),
      fleet: () => ({ agents: [] }),
      appendLog: (row) => { logged.push(row.kind); },
      fileHandled() {},
      send: (msg) => { sent.push(msg); }
    }
  });
  vm.runInContext(fnJs('sendOpsStandupWith'), context);
  const hour = (killed) => context.sendOpsStandupWith(standup, null, false, null, killed);

  hour(null);
  hour(null);
  assert.deepEqual(logged, ['standup-acked', 'standup-skipped'], 'the floor is quiet and unchanged');
  assert.equal(sent.length, 0);

  const at = Date.parse('2026-12-23T16:58:00Z');
  const kills = [at, at + 3_600_000].map((ms) => killedProblem('checking worktrees', 900_000, ms));
  kills.forEach(hour);
  assert.equal(sent.length, 2, 'each kill sends a standup');
  sent.forEach((msg, i) => {
    assert.equal(msg.bossKind, 'standup', 'a standup the Boss reads, not a digest line');
    assert.ok(msg.body.includes(`Needs you:\n- ${kills[i]}`));
  });
  assert.match(sent[0].body, /cut short at 2026-12-23 10:58 CST: it was killed after 15 min while checking worktrees/);

  hour(null);
  assert.equal(sent.length, 2, 'an hour whose scan finishes sends nothing');
});

test('the scan child is a main build entry', () => {
  const config = fs.readFileSync(path.join(ROOT, 'electron.vite.config.ts'), 'utf8');
  assert.match(config, /standupScanChild:\s*resolve\(__dirname,\s*'src\/main\/standupScanChild\.ts'\)/);
});

test('the scan child imports nothing from electron, directly or through its modules', () => {
  const seen = new Set();
  const electronUsers = [];
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+'([^']+)'/g)) {
      const spec = m[1];
      if (spec === 'electron' || spec.startsWith('electron/')) electronUsers.push(path.relative(ROOT, file));
      if (!spec.startsWith('.')) continue;
      const base = path.resolve(path.dirname(file), spec);
      const hit = [base + '.ts', path.join(base, 'index.ts'), base].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (hit) visit(hit);
    }
  };
  const entry = path.join(ROOT, 'src/main/standupScanChild.ts');
  assert.ok(fs.existsSync(entry), 'src/main/standupScanChild.ts must exist');
  visit(entry);
  assert.deepEqual(electronUsers, [], 'the child runs under ELECTRON_RUN_AS_NODE, where Electron app APIs are absent');
});
