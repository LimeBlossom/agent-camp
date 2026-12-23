'use strict';
// A run far past what its game and executeMethod have needed before is ended early (the broker's own history).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { until } = require('../test-support/wait.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');

const START_MS = Date.parse('2026-12-21T05:00:00Z');
const linuxOnly = { skip: process.platform !== 'linux' };
const METHOD = 'FireCapture.Run';
const REFRESHED = 'Application.AssetDatabase Initial Refresh End';
// The stall watch is off so that only the two clocks can end a run.
const noStall = () => 0;
const ASKED_SEC = 3600;

function harness(t, { deps = {}, warm = true } = {}) {
  const fs = installFakeDisk(t, START_MS);
  const home = '/fake/md-unity-history';
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const project = path.join(ws, 'G1');
  fs.mkdirSync(path.join(project, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  fs.writeFileSync(path.join(project, 'ProjectSettings', 'ProjectSettings.asset'), 'PlayerSettings:\n  companyName: Studio\n  productName: Game\n');
  if (warm) {
    fs.mkdirSync(path.join(project, 'Library'), { recursive: true });
    fs.writeFileSync(path.join(project, 'Library', 'ArtifactDB'), '');
  }
  fs.mkdirSync(path.join(hive, 'agents', 'a1', 'unity-requests'), { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '', { mode: 0o755 });
  // The shared fake reads nothing through a descriptor; the refresh scan reads that way.
  const fds = [];
  fs.openSync = (p) => fds.push(p) - 1;
  fs.readSync = (fd, buf, offset, length, position) => fs.readFileSync(fds[fd]).copy(buf, offset, position, position + length);
  const fio = fakeBrokerIo();
  const logs = [];
  const clock = { now: START_MS };
  const broker = new UnityBroker(withFixedMemory({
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
    now: () => clock.now,
    stallMinutes: noStall,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    readMeminfo: () => 'MemAvailable:   67108864 kB\n',
    readMemoryPressure: () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    ...deps
  }));
  let n = 0;
  /** Starts a request and returns once its stand-in Unity is up. */
  const start = async (body = {}) => {
    const f = path.join(hive, 'agents', 'a1', 'unity-requests', `r${++n}.json`);
    fs.writeFileSync(f, JSON.stringify({ project, executeMethod: METHOD, args: ['-quit'], timeoutSec: ASKED_SEC, ...body }));
    const before = fio.children.length;
    const done = broker.handle('a1', f);
    await until(() => fio.children.length > before);
    const row = logs.filter((e) => e.kind === 'unity-run-start').pop();
    return { done, child: fio.children[before], timeoutSec: row.timeoutSec, limitSec: row.historyLimitSec };
  };
  /** Unity writes that its first asset refresh is over. */
  const refreshed = (child) => fs.writeFileSync(child.args[child.args.indexOf('-logFile') + 1], `${REFRESHED}\n`);
  /** Moves the broker's clock and its timers together, a stall-watch tick at a time. */
  const pass = (sec) => {
    for (let left = sec; left > 0; left -= 30) {
      const step = Math.min(30, left);
      clock.now += step * 1000;
      fio.advance(step * 1000);
    }
  };
  const killed = (child) => fio.kills.filter((k) => k.pid === child.pid).map((k) => k.sig);
  /** A run that exits cleanly after `sec` seconds. */
  const ran = async (sec, body) => {
    const r = await start(body);
    clock.now += sec * 1000;
    r.child.emit('exit', 0, null);
    const out = await r.done;
    assert.equal(out.result.ok, true, out.result.reason);
    return r.limitSec;
  };
  return { fs, hive, fio, logs, start, ran, refreshed, pass, killed };
}

// FireCapture.Run over 12-15 to 12-22: successes of up to 666 s, two runs hung until 900 s and 913 s.
const DURATIONS = [103, 88, 394, 101, 666];

test('after enough successful runs, the next one is ended at 3x the longest, and says why', linuxOnly, async (t) => {
  const h = harness(t);
  for (const sec of DURATIONS) assert.equal(await h.ran(sec), undefined, 'too little history sets no limit');
  const r = await h.start();
  assert.equal(r.limitSec, 1998);
  assert.equal(r.timeoutSec, ASKED_SEC);
  h.refreshed(r.child);
  h.pass(1998);
  assert.deepEqual(h.killed(r.child), []);
  h.pass(60);
  assert.equal(h.killed(r.child)[0], 'SIGTERM');
  r.child.emit('exit', null, 'SIGTERM');
  const out = await r.done;
  assert.match(out.result.reason, /^timed out after 1998s; the process group was killed/);
  assert.match(out.result.reason, /3x the longest of 5 successful runs of FireCapture\.Run \(666s\)/);
  assert.match(out.result.reason, /counted from the end of its first asset refresh/);
});

// A checkout with no baked maps spends up to 1546 s in that refresh (grookey play-575-nosel-r3).
test('the limit does not count the first asset refresh, however long', linuxOnly, async (t) => {
  const h = harness(t);
  h.fs.writeFileSync(path.join(h.hive, 'unity-run-history.json'), JSON.stringify({ 'Studio/Game|FireCapture.Run': [60, 61, 62, 63, 64] }));
  const r = await h.start();
  h.pass(1800);
  assert.deepEqual(h.killed(r.child), [], 'no limit while the refresh has not ended');
  h.refreshed(r.child);
  h.pass(1200);
  assert.deepEqual(h.killed(r.child), []);
  h.pass(60);
  assert.equal(h.killed(r.child)[0], 'SIGTERM');
});

test('a run whose log never shows the refresh keeps only its asked timeout', linuxOnly, async (t) => {
  const h = harness(t);
  h.fs.writeFileSync(path.join(h.hive, 'unity-run-history.json'), JSON.stringify({ 'Studio/Game|FireCapture.Run': [60, 61, 62, 63, 64] }));
  const r = await h.start();
  h.pass(ASKED_SEC - 30);
  assert.deepEqual(h.killed(r.child), []);
  h.pass(60);
  assert.equal(h.killed(r.child)[0], 'SIGTERM');
  r.child.emit('exit', null, 'SIGTERM');
  assert.equal((await r.done).result.reason, `timed out after ${ASKED_SEC}s; the process group was killed`);
});

test('history survives a restart, and the floor holds a short kind at 1200 s', linuxOnly, async (t) => {
  const h = harness(t);
  h.fs.writeFileSync(path.join(h.hive, 'unity-run-history.json'), JSON.stringify({ 'Studio/Game|FireCapture.Run': [60, 61, 62, 63, 64] }));
  assert.equal((await h.start()).limitSec, 1200);
});

const untouched = [
  ['a project with no imported Library', { warm: false }, {}],
  ['a test run', {}, { executeMethod: undefined, args: ['-runTests', '-testPlatform', 'EditMode'] }],
  ['a build', {}, { executeMethod: 'BuildScripts.BuildWebGLRelease' }],
  ['multiplier 0', { deps: { historyLimit: () => ({ multiplier: 0 }) } }, {}]
];
for (const [name, opts, body] of untouched) {
  test(`${name} keeps the asked timeout`, linuxOnly, async (t) => {
    const h = harness(t, opts);
    const key = `Studio/Game|${body.executeMethod ?? METHOD}`;
    h.fs.writeFileSync(path.join(h.hive, 'unity-run-history.json'), JSON.stringify({ [key]: [60, 61, 62, 63, 64] }));
    const r = await h.start(body);
    assert.equal(r.limitSec, undefined);
    assert.equal(r.timeoutSec, ASKED_SEC);
  });
}

test('bad settings fall back to the defaults', linuxOnly, async (t) => {
  const h = harness(t, { deps: { historyLimit: () => ({ multiplier: -1, floorSec: 'x', minRuns: 0, window: 1.5 }) } });
  h.fs.writeFileSync(path.join(h.hive, 'unity-run-history.json'), JSON.stringify({ 'Studio/Game|FireCapture.Run': [500, 500, 500, 500, 500] }));
  assert.equal((await h.start()).limitSec, 1500);
});

test('an unreadable history file keeps the asked timeout', linuxOnly, async (t) => {
  const h = harness(t);
  h.fs.writeFileSync(path.join(h.hive, 'unity-run-history.json'), '{ torn');
  assert.equal((await h.start()).limitSec, undefined);
});

test('the run\'s owner file keeps the asked timeout, which is what a broker that adopts it goes by', linuxOnly, async (t) => {
  const h = harness(t);
  h.fs.writeFileSync(path.join(h.hive, 'unity-run-history.json'), JSON.stringify({ 'Studio/Game|FireCapture.Run': [500, 500, 500, 500, 500] }));
  const r = await h.start();
  const results = path.dirname(h.logs.length ? r.child.args[r.child.args.indexOf('-logFile') + 1] : '');
  const owner = JSON.parse(h.fs.readFileSync(path.join(results, 'owner.json'), 'utf8'));
  assert.equal(owner.timeoutSec, ASKED_SEC);
});
