'use strict';

// Cards task-20261222013000-605 and task-20261223133447-685: a WWR gate lane says why it left no verdict, logs how it
// ran, and its Core lane outranks worker scopes for the CPU. Real git; dotnet and systemd-run are stand-ins on PATH.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const SKIP = { skip: process.platform !== 'linux', timeout: 30_000 };
const trx = (total) => `<TestRun><ResultSummary><Counters total="${total}" failed="0" /></ResultSummary></TestRun>`;
const WRITE_TRX = (total) => `printf '%s' '${trx(total)}' > "$trx"`;
// The Dec 21 17:34 CST shape: dotnet exits non-zero and leaves no TRX.
const BROKEN_BUILD = 'echo "/w/tree/Core/Core.csproj : error NETSDK1060: Error reading assets file"; echo "from stderr" >&2; exit 1';
const FINISHED = 'echo "  Passed Core.Tests.A.One [12 ms]"; echo "  Failed Core.Tests.A.Two [3 s]"';
const NUNIT = '<test-run total="2" failed="0"></test-run>';

function floor(t, dotnetScript) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-diag-'));
  t.after(() => rmTree(home));
  const bin = path.join(home, 'bin');
  const scopeLog = path.join(home, 'scopes.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(scopeLog, '');
  fs.writeFileSync(path.join(bin, 'systemd-run'), `#!/bin/sh\necho "$*" >> '${scopeLog}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const dotnet = (script) => fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\nfor a in "$@"; do case "$a" in "trx;LogFileName="*) trx="${'$'}{a#trx;LogFileName=}";; esac; done\n${script}\n`, { mode: 0o755 });
  dotnet(dotnetScript);
  const oldPath = process.env.PATH;
  const oldOff = process.env.MD_NO_AGENT_SCOPE;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  delete process.env.MD_NO_AGENT_SCOPE;
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldOff === undefined) delete process.env.MD_NO_AGENT_SCOPE; else process.env.MD_NO_AGENT_SCOPE = oldOff;
  });
  const repo = path.join(home, 'wwr');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'master');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const head = git('rev-parse', 'HEAD');
  const gt = loadTs('src/main/gtMergeSuite.ts');
  const scratchRoot = path.join(home, 'scratch');
  const run = (lanes = 'core', runEditMode = async () => ({ log: '' }), extra = {}, signal = undefined) =>
    gt.runGtSnapshot(repo, head, { scratchRoot, runEditMode, ...extra }, signal, lanes);
  const gateRoot = () => path.join(scratchRoot, 'md-gt-gate', fs.readdirSync(path.join(scratchRoot, 'md-gt-gate'))[0]);
  const scopes = () => fs.readFileSync(scopeLog, 'utf8').split('\n').filter((l) => / dotnet /.test(l));
  return { gt, home, repo, head, run, gateRoot, scratchRoot, scopes, dotnet };
}

const rejected = async (promise) => promise.then(() => assert.fail('resolved'), (e) => e.message);
/** EditMode that fails only once the gate has stopped it, so the Core lane always fails first. */
const refusedWhenStopped = (_tree, _xml, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('broker refused')), { once: true }));

for (const lanes of ['core', 'all']) {
  test(`no TRX on the ${lanes} path: the error carries dotnet's exit code and output`, SKIP, async (t) => {
    const f = floor(t, BROKEN_BUILD);
    const message = await rejected(f.run(lanes, refusedWhenStopped));
    assert.match(message.split('\n')[0], /^Core wrote no test results \(dotnet exit 1: Core\.csproj : error NETSDK1060/);
    assert.match(message, /dotnet stdout[\s\S]*Error reading assets file[\s\S]*dotnet stderr[\s\S]*from stderr/);
    assert.doesNotMatch(message, /broker refused/, 'a lane stopped by the other is not the cause');
  });
}

test('a TRX with no tests carries the output, cut to the last 40 lines', SKIP, async (t) => {
  const f = floor(t, `${WRITE_TRX(0)}\nseq -f 'line %g' 100; exit 1`);
  const message = await rejected(f.run());
  assert.match(message, /^Core ran no tests \(dotnet exit 1\)/);
  assert.match(message, /^line 61$/m);
  assert.doesNotMatch(message, /^line 60$/m);
});

test('a Core lane that failed by itself is reported even when EditMode voided the run first', () => {
  const { voidedRunError } = loadTs('src/main/gtLaneOutput.ts');
  const edit = new Error('broker refused');
  const own = voidedRunError(edit, { status: 'rejected', reason: new Error('Core wrote no test results (dotnet exit 1)\nfrom stderr') });
  assert.match(own.message, /^Core wrote no test results \(dotnet exit 1\)\nfrom stderr\n--- EditMode failed too\nbroker refused$/);
  const stopped = Object.assign(new Error('nice aborted'), { aborted: true });
  assert.equal(voidedRunError(edit, { status: 'rejected', reason: stopped }), edit);
  assert.equal(voidedRunError(edit, { status: 'fulfilled', value: null }), edit);
});

test('a timed-out Core run keeps its output tail and the tests it had finished', SKIP, async (t) => {
  const f = floor(t, `${FINISHED}; echo "from stderr" >&2; exec tail -f /dev/null`);
  const rows = [];
  const message = await rejected(f.run('core', undefined, { coreTimeoutMs: 8000, onLane: (r) => rows.push(r) }));
  assert.match(message.split('\n')[0], /^Core dotnet timed out after 1 min \(2 tests finished, list in .*core-unfinished-tests\.log/);
  assert.match(message, /Core\.Tests\.A\.Two[\s\S]*from stderr/);
  assert.match(fs.readFileSync(path.join(f.gateRoot(), 'core-unfinished-tests.log'), 'utf8'), /Passed Core\.Tests\.A\.One \[12 ms\]\n\s*Failed Core\.Tests\.A\.Two \[3 s\]/);
  assert.equal(rows[0].outcome, 'timeout');
  assert.equal(rows[0].testsFinished, 2);
  assert.match(f.scopes()[0], /--logger console;verbosity=normal/);
});

test('a signal-killed Core run throws with the signal and the tail, though it left a partial TRX', SKIP, async (t) => {
  const f = floor(t, `${WRITE_TRX(1)}; ${FINISHED}; kill -9 $$`);
  const message = await rejected(f.run());
  assert.match(message, /^Core dotnet was killed by SIGKILL \(2 tests finished/);
  assert.match(message, /Core\.Tests\.A\.One/);
});

/** A Core run that has printed two finished tests and hangs; `started` resolves once it has. */
function hangingCore(t) {
  const f = floor(t, 'exit 0');
  const marker = path.join(f.home, 'printed');
  f.dotnet(`${FINISHED}; echo "from stderr" >&2; : > '${marker}'; exec tail -f /dev/null`);
  return { ...f, started: () => until(() => fs.existsSync(marker)) };
}

const gateDeadline = () => loadTs('src/main/jobDeadline.ts').raceDeadline(new Promise(() => {}), 1, 'WWR gate').catch((e) => e);

test('a Core run cut by the gate deadline keeps its tail and the tests it had finished', SKIP, async (t) => {
  const f = hangingCore(t);
  const gate = new AbortController();
  const rows = [];
  const failed = rejected(f.run('all', refusedWhenStopped, { onLane: (r) => rows.push(r) }, gate.signal));
  await f.started();
  gate.abort(await gateDeadline());
  const message = await failed;
  assert.match(message.split('\n')[0], /^Core dotnet was stopped: WWR gate timed out after 1 min \(2 tests finished, list in .*core-unfinished-tests\.log/);
  assert.match(message, /Core\.Tests\.A\.Two[\s\S]*from stderr/);
  assert.match(fs.readFileSync(path.join(f.gateRoot(), 'core-unfinished-tests.log'), 'utf8'), /Core\.Tests\.A\.Two/);
  const core = rows.find((r) => r.lane === 'Core');
  assert.deepEqual([core.outcome, core.testsFinished], ['timeout', 2]);
});

test('a Core run stopped by the other lane keeps nothing, also when the deadline passes afterwards', SKIP, async (t) => {
  const f = hangingCore(t);
  const gate = new AbortController();
  const late = await gateDeadline();
  const rows = [];
  const editFails = async () => {
    await f.started();
    // Queued, so it fires after the failed lane has stopped Core.
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => gate.abort(late))));
    throw new Error('broker refused');
  };
  assert.equal(await rejected(f.run('all', editFails, { onLane: (r) => rows.push(r) }, gate.signal)), 'broker refused');
  assert.equal(fs.existsSync(path.join(f.gateRoot(), 'core-unfinished-tests.log')), false);
  assert.equal(rows.find((r) => r.lane === 'Core').outcome, 'stopped');
});

test('EditMode cancelled after Core finished logs as stopped', SKIP, async (t) => {
  const f = floor(t, WRITE_TRX(1));
  const gate = new AbortController();
  const rows = [];
  const onLane = (r) => {
    rows.push(r);
    if (r.lane === 'Core') gate.abort();
  };
  await rejected(f.run('all', refusedWhenStopped, { onLane }, gate.signal));
  assert.deepEqual(rows.map((r) => `${r.lane} ${r.outcome}`), ['Core passed', 'EditMode stopped']);
});

test('a failed test printed by the console logger is not taken for the cause', () => {
  const { laneError } = loadTs('src/main/gtLaneOutput.ts');
  const stdout = '  Failed Core.Tests.A.Two [3 s]\n  Error Message:\n   Expected 1 but was 2\n  Passed Core.Tests.A.One [12 ms]';
  const error = laneError('Core dotnet timed out after 60 min', '2 tests finished', [['dotnet stdout', stdout], ['dotnet stderr', 'Unhandled exception. System.StackOverflowException']]);
  assert.match(error.message.split('\n')[0], /\(2 tests finished: Unhandled exception\. System\.StackOverflowException\)$/);
});

test('the gate aborts its lanes with its deadline as the reason', async () => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => '/fake/home');
  hive.appendLog = () => {};
  hive.gtSuiteJobBoundMs = 1;
  let signal;
  hive.gtSuiteRunner = (_plan, options) => {
    signal = options.signal;
    return new Promise(() => {});
  };
  await assert.rejects(hive.runGtGate({ repo: '/wwr', base: 'b'.repeat(40), candidate: 'c'.repeat(40) }, 'master'), /WWR gate timed out/);
  assert.equal(signal.reason.deadline, true);
});

test('EditMode with no results file reports the Unity exit and the end of its log', SKIP, async (t) => {
  const f = floor(t, WRITE_TRX(1));
  const message = await rejected(f.run('all', async () => ({ log: 'loading\nlicence server gone', reason: 'Unity exited with code 2; see unity.log' })));
  assert.match(message, /^EditMode wrote no results \(Unity: Unity exited with code 2/);
  assert.match(message, /licence server gone/);
});

test('each lane of a gate run logs one row with its time, outcome and pressure', SKIP, async (t) => {
  const f = floor(t, WRITE_TRX(1));
  const { setGtEditModeRunner, runGtMergeSuite } = f.gt;
  setGtEditModeRunner(async (_tree, xml) => { fs.writeFileSync(xml, NUNIT); return { log: '' }; }, f.scratchRoot);
  t.after(() => setGtEditModeRunner(null));
  const rows = [];
  const result = await runGtMergeSuite({ repo: f.repo, base: f.head, candidate: f.head }, { changedPaths: () => ['Assets/a.cs'], onLane: (r) => rows.push(r) });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(rows.map((r) => [r.lane, r.outcome, r.head]).sort(), [['Core', 'passed', f.head], ['EditMode', 'passed', f.head]]);
  for (const row of rows) {
    assert.ok(row.wallMs >= 0);
    for (const at of [row.start, row.end]) assert.deepEqual(Object.keys(at), ['load1', 'cpuSomeAvg10', 'ioSomeAvg10']);
  }
  assert.equal(rows.find((r) => r.lane === 'Core').cpuWeight, 500);
});

test('a lane stopped by the other logs as stopped', SKIP, async (t) => {
  const f = floor(t, BROKEN_BUILD);
  const rows = [];
  await rejected(f.run('all', refusedWhenStopped, { onLane: (r) => rows.push(r) }));
  assert.deepEqual(rows.map((r) => `${r.lane} ${r.outcome}`).sort(), ['Core no-results', 'EditMode stopped']);
});

test('the verdict keeps one line and hands the whole output to onUnverified', SKIP, async (t) => {
  const f = floor(t, BROKEN_BUILD);
  const told = [];
  const result = await f.gt.runGtMergeSuite({ repo: f.repo, base: f.head, candidate: f.head }, {
    changedPaths: () => ['Core/a.cs'],
    runSnapshot: () => f.run(),
    onUnverified: (failed) => told.push(failed)
  });
  assert.match(result.reason, /could not verify [0-9a-f]{8}: Core wrote no test results \(dotnet exit 1/);
  assert.doesNotMatch(result.reason, /\n/);
  assert.match(told[0].output, /from stderr/);
});

test('Camp logs what the gate reports as gt-lane-output and gt-gate-lane rows', async () => {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => '/fake/home');
  const logged = [];
  hive.appendLog = (row) => logged.push(row);
  hive.gtSuiteRunner = async (_plan, options) => {
    options.onUnverified({ repo: '/wwr', revision: 'abc', output: 'why\nmore' });
    options.onLane({ lane: 'Core', head: 'abc', outcome: 'passed', wallMs: 5 });
    return { ok: true, line: 'green' };
  };
  await hive.runGtGate({ repo: '/wwr', base: 'b'.repeat(40), candidate: 'c'.repeat(40) }, 'master');
  assert.deepEqual(logged, [
    { kind: 'gt-lane-output', target: 'master', repo: '/wwr', revision: 'abc', output: 'why\nmore' },
    { kind: 'gt-gate-lane', target: 'master', lane: 'Core', head: 'abc', outcome: 'passed', wallMs: 5 }
  ]);
});

test('the Core lane scope carries the gate CPU weight and follows the setting; a worker scope carries none', SKIP, async (t) => {
  const f = floor(t, WRITE_TRX(1));
  const { setGateCpuWeightSource } = loadTs('src/main/gtGateLane.ts');
  t.after(() => setGateCpuWeightSource(() => undefined));
  await f.run();
  setGateCpuWeightSource(() => 900);
  await f.run();
  setGateCpuWeightSource(() => 0);
  await f.run();
  assert.deepEqual(f.scopes().map((l) => /CPUWeight=(\d+) .*-- /.exec(l)?.[1]), ['500', '900', '500']);
  assert.doesNotMatch(loadTs('src/main/agentScope.ts').agentScopePrefix().join(' '), /CPUWeight/);
});

test('gateCpuWeight falls back on a value systemd would refuse, and Camp wires the setting', () => {
  const { gateCpuWeight } = loadTs('src/main/gtGateLane.ts');
  assert.deepEqual([1, 10000, 250].map(gateCpuWeight), [1, 10000, 250]);
  assert.deepEqual([undefined, null, 0, 10001, 1.5, -3, '900', NaN].map(gateCpuWeight), Array(8).fill(500));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainBrokers.ts'), 'utf8'), /setGateCpuWeightSource\(\(\) => readConfig\(\)\.gateCpuWeight\)/);
});

test('pressure is read from loadavg and PSI, and is null where it cannot be', () => {
  const { readGatePressure } = loadTs('src/main/gtGateLane.ts');
  const files = { '/proc/loadavg': '204.11 190.00 150.00 9/900 1', '/proc/pressure/cpu': 'some avg10=61.50 avg60=1 avg300=1 total=1\nfull avg10=0.00 total=0\n' };
  assert.deepEqual(readGatePressure((p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; }), { load1: 204.11, cpuSomeAvg10: 61.5, ioSomeAvg10: null });
});

test('a batch row can say what share of the run the disk stood stalled', () => {
  const { stallShare } = loadTs('src/main/slicePressure.ts');
  assert.deepEqual(stallShare({ atMs: 0, fullUs: { ioFullPct: 0 } }, { atMs: 1000, fullUs: { ioFullPct: 250_000 } }), { ioFullPct: 25 });
});

test('gate start removes dead and day-old run folders, and leaves a live or fresh one', SKIP, async (t) => {
  const f = floor(t, WRITE_TRX(1));
  await f.run();
  const root = f.gateRoot();
  const { campTempPrefix, thisOwner } = loadTs('src/main/campTempDir.ts');
  const dead = `${campTempPrefix('gt-run', { ...thisOwner(), pid: 2 ** 30 })}aaaaaa`;
  const live = `${campTempPrefix('gt-run')}bbbbbb`;
  for (const name of [dead, live, 'run-old', 'run-new']) fs.mkdirSync(path.join(root, name));
  const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
  fs.utimesSync(path.join(root, 'run-old'), twoDaysAgo, twoDaysAgo);
  await f.run();
  assert.deepEqual(fs.readdirSync(root).sort(), [live, 'run-new', 'tree'].sort());
});
