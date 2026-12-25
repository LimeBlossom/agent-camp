'use strict';
// A run's asked timeout is counted from the end of its first asset import. The import is ended only when it stops
// making progress, an overall limit ends anything left, and the result names the part that ran out.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { until } = require('../test-support/wait.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
const {
  RunClock, importStallMinutesFor, runLimitSecFor, UNITY_IMPORT_STALL_MINUTES_DEFAULT, UNITY_RUN_LIMIT_MINUTES_DEFAULT
} = loadTs('src/main/unityImport.ts');

const START_MS = Date.parse('2026-12-23T05:00:00Z');
const linuxOnly = { skip: process.platform !== 'linux' };
const MIN = 60;
const asset = (name) => `Start importing Assets/${name}.png using Guid(4baa3e36998444340acf911536a43805) (TextureImporter)`;
const importDone = (sec) => `Asset Pipeline Refresh (id=a0f36c1561cf3eadc9aeef53fef97231): Total: ${sec} seconds - Initiated by InitialRefreshV2(ForceSynchronousImport)`;

function harness(t, deps = {}) {
  const fs = installFakeDisk(t, START_MS);
  const home = '/fake/md-unity-import';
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
  // The shared fake reads nothing through a descriptor; the import scan reads that way.
  const fds = [];
  fs.openSync = (p) => fds.push(p) - 1;
  fs.readSync = (fd, buf, offset, length, position) => fs.readFileSync(fds[fd]).copy(buf, offset, position, position + length);
  const fio = fakeBrokerIo();
  const reaps = [];
  const clock = { now: START_MS };
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: ws, extraDirs: [] }),
    notify: () => {},
    log: () => {},
    io: fio.io,
    packageCacheSource: () => null,
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {}, watch: (_pgid, atMs) => reaps.push((atMs - START_MS) / 1000) }),
    now: () => clock.now,
    // Off outside the import, so only the clocks under test can end a run.
    stallMinutes: () => 0,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    readMeminfo: () => 'MemAvailable:   67108864 kB\n',
    readMemoryPressure: () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    ...deps
  }));
  const start = async (timeoutSec, gate = false) => {
    const queue = gate ? path.join(hive, 'unity-preflight', 'requests') : path.join(hive, 'agents', 'a1', 'unity-requests');
    const f = path.join(queue, 'r1.json');
    fs.writeFileSync(f, JSON.stringify({ project, executeMethod: 'FireCapture.Run', args: ['-quit'], timeoutSec }));
    const done = gate ? broker.handlePreflight(f) : broker.handle('a1', f);
    await until(() => fio.children.length > 0);
    const child = fio.children[0];
    const log = child.args[child.args.indexOf('-logFile') + 1];
    let text = '';
    /** The fake Unity writes a log line now. */
    const say = (line) => {
      text += `${line}\n`;
      fs.writeFileSync(log, text);
      fs.utimesSync(log, clock.now / 1000, clock.now / 1000);
    };
    const exit = async (code, signal = null) => { child.emit('exit', code, signal); return (await done).result; };
    const kills = () => fio.kills.filter((k) => k.pid === child.pid).map((k) => k.sig);
    const owner = () => JSON.parse(fs.readFileSync(path.join(path.dirname(log), 'owner.json'), 'utf8'));
    return { say, exit, kills, owner };
  };
  /** Moves the broker's clock and its timers together, a stall-watch tick at a time. */
  const pass = (sec) => {
    for (let left = sec; left > 0; left -= 30) {
      const step = Math.min(30, left);
      clock.now += step * 1000;
      fio.advance(step * 1000);
    }
  };
  return { broker, start, pass, reaps };
}

test('a slow import then a normal test passes: the import does not count against timeoutSec', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(120);
  for (let i = 0; i < 5; i++) { r.say(asset(`a${i}`)); h.pass(10 * MIN); }
  assert.deepEqual(r.kills(), [], 'still importing 50 minutes in');
  r.say(importDone('2999.6'));
  h.pass(100);
  assert.deepEqual(r.kills(), []);
  const result = await r.exit(0);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.reason, undefined);
  assert.equal(result.importedAssets, 5);
  assert.equal(result.importSec, 3000);
  assert.equal(result.ranOut, undefined);
});

test('an import that stops making progress is ended and named', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(120);
  for (let i = 0; i < 3; i++) { r.say(asset(`a${i}`)); h.pass(10 * MIN); }
  // The last line is 10 minutes old; the window is 30.
  h.pass(20 * MIN);
  assert.deepEqual(r.kills(), []);
  h.pass(30);
  assert.equal(r.kills()[0], 'SIGTERM');
  const result = await r.exit(null, 'SIGTERM');
  assert.equal(result.ok, false);
  assert.match(result.reason, /^stalled: no progress .* for 30 minutes; the process group was killed; ran out in: import, 3 assets, 3030 s$/);
  assert.equal(result.ranOut, 'import');
});

test('the silent scan before the first asset is not ended early', linuxOnly, async (t) => {
  // roster-stills-refresh-1 (2026-12-23) printed this line and then nothing for over 14 minutes.
  const h = harness(t);
  const r = await h.start(900);
  r.say('Application.AssetDatabase Initial Refresh Start');
  h.pass(25 * MIN);
  assert.deepEqual(r.kills(), []);
  r.say(importDone(1500));
  h.pass(60);
  assert.equal((await r.exit(0)).ok, true);
});

test('the import stall window is a setting read at each check', linuxOnly, async (t) => {
  const h = harness(t, { importStallMinutes: () => 2 });
  const r = await h.start(3600);
  r.say(asset('a'));
  h.pass(3 * MIN);
  assert.equal(r.kills()[0], 'SIGTERM');
});

test('a test that hangs after its import is ended at timeoutSec, counted from the end of the import', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(120);
  r.say(asset('a'));
  r.say(asset('b'));
  h.pass(10 * MIN);
  r.say(importDone('600.4'));
  h.pass(120);
  assert.deepEqual(r.kills(), []);
  h.pass(60);
  assert.equal(r.kills()[0], 'SIGTERM');
  const result = await r.exit(null, 'SIGTERM');
  assert.equal(result.reason, 'timed out after 120s; the process group was killed; ran out in: test, after an import of 2 assets in 600 s');
  assert.equal(result.ranOut, 'test');
});

test('a run with no import in its log is ended at timeoutSec from its start', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(120);
  r.say('Running tests');
  h.pass(90);
  assert.deepEqual(r.kills(), []);
  h.pass(30);
  assert.equal(r.kills()[0], 'SIGTERM');
  const result = await r.exit(null, 'SIGTERM');
  assert.equal(result.reason, 'timed out after 120s; the process group was killed');
  assert.equal(result.ranOut, undefined);
  assert.equal(result.importSec, undefined);
});

for (const [name, lines] of [
  ['with its start line', ['Application.AssetDatabase Initial Refresh Start', importDone('4.2')]],
  ['with its end line only', [importDone('4.2')]]
]) {
  test(`a warm refresh that imports no asset is not reported as an import, ${name}`, linuxOnly, async (t) => {
    const h = harness(t);
    const r = await h.start(120);
    for (const line of lines) r.say(line);
    h.pass(180);
    assert.equal(r.kills()[0], 'SIGTERM');
    const result = await r.exit(null, 'SIGTERM');
    assert.equal(result.reason, 'timed out after 120s; the process group was killed');
    assert.deepEqual([result.importSec, result.importedAssets, result.ranOut], [undefined, undefined, undefined]);
  });
}

test('a warm refresh leaves no import facts on a passing run', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(120);
  r.say(importDone('4.2'));
  h.pass(60);
  const result = await r.exit(0);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual([result.importSec, result.importedAssets], [undefined, undefined]);
});

test('a scan that stalls before its first asset is named without an asset count', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(120);
  r.say('Application.AssetDatabase Initial Refresh Start');
  h.pass(31 * MIN);
  assert.equal(r.kills()[0], 'SIGTERM');
  const result = await r.exit(null, 'SIGTERM');
  assert.match(result.reason, /; ran out in: import, before its first asset, \d+ s$/);
  assert.equal(result.ranOut, 'import');
  assert.deepEqual([result.importSec, result.importedAssets], [undefined, undefined]);
});

// What real logs hold after a refresh that starts and never prints its end: scripts that do not compile
// (gt-gate-1797069163495-b0dmjo). A loaded project closes the refresh as well, should a log ever lack the end line.
const REFRESH_START = 'Application.AssetDatabase Initial Refresh Start';
const noEndLogs = [
  ['its scripts do not compile', [
    REFRESH_START,
    "Assets/Scripts/A.cs(163,49): error CS0246: The type or namespace name 'Tween' could not be found",
    'AssetDatabase: script compilation time: 8.751172s',
    'Scripts have compiler errors.'
  ]],
  ['its project has loaded', [REFRESH_START, '[Project] Loading completed in 12.3 seconds', 'Running tests']]
];
for (const [name, lines] of noEndLogs) {
  test(`a refresh with no end line and no asset is no import once ${name}`, linuxOnly, async (t) => {
    const h = harness(t);
    const r = await h.start(120);
    r.say(lines[0]);
    h.pass(30);
    for (const line of lines.slice(1)) r.say(line);
    h.pass(60);
    assert.deepEqual(r.kills(), []);
    h.pass(30);
    assert.equal(r.kills()[0], 'SIGTERM', 'ended at timeoutSec from the start');
    const result = await r.exit(null, 'SIGTERM');
    assert.equal(result.reason, 'timed out after 120s; the process group was killed');
    assert.deepEqual([result.importSec, result.importedAssets, result.ranOut], [undefined, undefined, undefined]);
  });

  test(`the normal stall window applies once ${name}`, linuxOnly, async (t) => {
    const h = harness(t, { stallMinutes: () => 10, importStallMinutes: () => 30 });
    const r = await h.start(3600);
    for (const line of lines) r.say(line);
    h.pass(9 * MIN);
    assert.deepEqual(r.kills(), []);
    h.pass(2 * MIN);
    assert.equal(r.kills()[0], 'SIGTERM');
    const result = await r.exit(null, 'SIGTERM');
    assert.doesNotMatch(result.reason, /import/);
    assert.equal(result.ranOut, undefined);
  });
}

test('a slow refresh of a kept Library does not count against timeoutSec before its first asset', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(900);
  r.say(REFRESH_START);
  h.pass(19 * MIN);
  r.say('- Loaded All Assemblies, in 1162.238 seconds');
  h.pass(5 * MIN);
  assert.deepEqual(r.kills(), []);
  r.say(importDone('1440'));
  h.pass(10 * MIN);
  const result = await r.exit(0);
  assert.equal(result.ok, true, result.reason);
});

test('the overall limit ends an import that keeps making progress', linuxOnly, async (t) => {
  const h = harness(t, { runLimitMinutes: () => 60 });
  const r = await h.start(120);
  for (let i = 0; i < 5; i++) { r.say(asset(`a${i}`)); h.pass(10 * MIN); }
  r.say(asset('a5'));
  h.pass(10 * MIN - 30);
  assert.deepEqual(r.kills(), []);
  h.pass(30);
  assert.equal(r.kills()[0], 'SIGTERM');
  const result = await r.exit(null, 'SIGTERM');
  assert.equal(result.reason, 'timed out after 3600s; the process group was killed; ran out in: import, 6 assets, 3600 s, at the overall limit');
});

test('the overall limit also ends the test after a long import', linuxOnly, async (t) => {
  const h = harness(t, { runLimitMinutes: () => 60 });
  const r = await h.start(3600);
  r.say(asset('a'));
  h.pass(10 * MIN);
  r.say(importDone('600'));
  h.pass(50 * MIN - 30);
  assert.deepEqual(r.kills(), []);
  h.pass(30);
  assert.equal(r.kills()[0], 'SIGTERM');
  const result = await r.exit(null, 'SIGTERM');
  assert.equal(result.reason, 'timed out after 3600s; the process group was killed; ran out in: test, after an import of 1 asset in 600 s, at the overall limit');
});

test('a merge-gate run still ends at the timeout its gate waits for, import included', linuxOnly, async (t) => {
  const h = harness(t);
  const r = await h.start(600, true);
  r.say(asset('a'));
  h.pass(600 - 30);
  assert.deepEqual(r.kills(), []);
  h.pass(30);
  assert.equal(r.kills()[0], 'SIGTERM');
  const result = await r.exit(null, 'SIGTERM');
  assert.match(result.reason, /^timed out after 600s; .*ran out in: import, 1 asset, 600 s, at the overall limit$/);
});

test('the run\'s end, as the restart banner, the standup and the display helper see it, follows the import', linuxOnly, async (t) => {
  const h = harness(t);
  const slackSec = 30;
  const overallSec = UNITY_RUN_LIMIT_MINUTES_DEFAULT * MIN;
  const r = await h.start(120);
  assert.equal(h.broker.activeRuns()[0].timeoutSec, 120);
  assert.deepEqual(h.reaps, [overallSec + slackSec], 'the helper cannot see an import, so it starts at the overall limit');
  r.say(asset('a'));
  h.pass(10 * MIN);
  assert.equal(h.broker.activeRuns()[0].timeoutSec, overallSec);
  r.say(importDone('600'));
  h.pass(30);
  assert.equal(h.broker.activeRuns()[0].timeoutSec, 630 + 120);
  assert.equal(h.reaps.at(-1), 630 + 120 + slackSec);
  assert.equal(r.owner().importEndedMs, START_MS + 630_000, 'kept for the broker of the next Camp');
  await r.exit(0);
});

test('RunClock finds lines split across reads and stops reading once the import ended', () => {
  const log = `${asset('a')}\n${asset('b')}\nApplication.AssetDatabase Initial Refresh End\n${asset('later')}\n`;
  let reads = 0;
  const clock = new RunClock({
    startedMs: 0, timeoutSec: 60, overallSec: 7200,
    read: (offset) => { reads++; return Buffer.from(log.slice(offset, offset + 7)); }
  });
  for (let i = 0; i < log.length; i++) clock.follow(5000);
  assert.equal(clock.importEndedMs, 5000);
  assert.deepEqual(clock.facts(9000), { importSec: 5, importedAssets: 2 }, 'a later refresh is not the first import');
  assert.ok(reads < log.length / 7, `${reads} reads`);
});

test('bad settings fall back to the defaults, and the settings reach the broker live', () => {
  for (const bad of [undefined, null, 'x', -1, NaN, Infinity, 1441]) {
    assert.equal(importStallMinutesFor(bad), UNITY_IMPORT_STALL_MINUTES_DEFAULT, String(bad));
    assert.equal(runLimitSecFor(bad, 600, false), UNITY_RUN_LIMIT_MINUTES_DEFAULT * 60, String(bad));
  }
  assert.equal(importStallMinutesFor(0), 0, '0 disables');
  assert.equal(runLimitSecFor(0, 600, false), UNITY_RUN_LIMIT_MINUTES_DEFAULT * 60, 'the overall limit cannot be turned off');
  assert.equal(runLimitSecFor(30, 600, false), 1800);
  assert.equal(runLimitSecFor(30, 600, true), 600);
  let cfg = { unityImportStallMinutes: 5, unityRunLimitMinutes: 90 };
  const deps = unityBrokerConfigDeps(() => cfg);
  assert.deepEqual([deps.importStallMinutes(), deps.runLimitMinutes()], [5, 90]);
  cfg = { unityImportStallMinutes: 6, unityRunLimitMinutes: 91 };
  assert.deepEqual([deps.importStallMinutes(), deps.runLimitMinutes()], [6, 91]);
});
