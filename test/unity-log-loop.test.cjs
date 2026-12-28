'use strict';

// A batch Unity repeated one log line 345,895 times (45 MB) for an hour. A growing log counts as progress, so no
// quiet window ever ended it. The broker now ends a run whose log only repeats itself and reports it as hung.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
const { LogLoopWatch, logLoopMinutesFor, UNITY_LOG_LOOP_MINUTES_DEFAULT } = loadTs('src/main/unityLogLoop.ts');
const LINUX = { skip: process.platform !== 'linux' };

// The line from the run of 2026-12, with a stand-in home.
const GI_LINE = 'Failed to create GICache directory at the default location: /home/u/.cache/unity3d/GiCache';
const GI_MESSAGE = `${GI_LINE}\n(Filename:  Line: 162)\n\n`;
const MIN = 60_000;
const TICK_MS = 30_000;
const NO_OTHER_WORK = () => 0;

function tmp(t, prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTree(d));
  return d;
}

/** A watch over a real file and a hand-driven clock: feed(text) appends, then checks 30 s later. */
function watched(t, minutes = 10) {
  const log = path.join(tmp(t, 'log-loop-'), 'unity.log');
  fs.writeFileSync(log, '');
  const watch = new LogLoopWatch(log);
  const w = { log, now: 1_000 * MIN };
  w.feed = (text, otherWork = NO_OTHER_WORK) => {
    fs.appendFileSync(log, text);
    w.now += TICK_MS;
    return watch.check(w.now, minutes, otherWork);
  };
  /** Feeds the text once a tick for `mins`; the first verdict, or null. */
  w.feedFor = (mins, textAt, otherWork) => {
    for (let i = 0; i < (mins * MIN) / TICK_MS; i++) {
      const verdict = w.feed(textAt(i), otherWork);
      if (verdict !== null) return verdict;
    }
    return null;
  };
  return w;
}

test('a log that only repeats one message is a loop once the window passes, and not before', (t) => {
  const w = watched(t);
  w.feed('Opening scene Assets/Demo/DemoScene.unity\nBaking Adaptive Probe Volumes\n');
  const start = w.now;
  assert.equal(w.feedFor(30, () => GI_MESSAGE.repeat(200)), GI_LINE, 'the message is named, not its Filename line');
  const took = (w.now - start) / MIN;
  assert.ok(took >= 10 && took <= 11, `ended after ${took} minutes`);
});

test('a repeated message with a long stack trace is a loop', (t) => {
  const w = watched(t);
  const stack = Array.from({ length: 40 }, (_, i) => `Demo.Frame${i}:Call () (at Assets/Demo/Frame${i}.cs:1)`).join('\n');
  assert.equal(w.feedFor(30, () => `${GI_LINE}\n${stack}\n(Filename:  Line: 162)\n\n`.repeat(100)), GI_LINE);
});

test('a log that keeps saying new things is not a loop, however much of it repeats', (t) => {
  const w = watched(t);
  assert.equal(w.feedFor(60, (i) => `${GI_MESSAGE.repeat(200)}Baked probe batch ${i}\n`), null);
});

/** One line a second, as a tick's worth of log. */
const heartbeat = (line) => `${line}\n`.repeat(TICK_MS / 1000);

test('a line logged once a second is never a loop, however long it runs or wide the window is', (t) => {
  for (const minutes of [10, 60]) {
    const w = watched(t, minutes);
    assert.equal(w.feedFor(180, () => heartbeat('Waiting for the job queue')), null, `${minutes} minute window`);
  }
});

test('repeats from before other work stopped do not count against a line that has since slowed down', (t) => {
  const w = watched(t);
  assert.equal(w.feedFor(20, () => `${GI_LINE}\n`.repeat(200), () => w.now - MIN), null);
  const lastWork = w.now;
  assert.equal(w.feedFor(60, () => heartbeat(GI_LINE), () => lastWork), null);
});

test('a burst of one line followed by silence is not a loop when the line comes back', (t) => {
  const w = watched(t);
  w.feed(GI_MESSAGE.repeat(5000));
  w.now += 20 * MIN;
  assert.equal(w.feed(GI_MESSAGE), null);
});

test('new output or Library files keep a repeating run alive, and it is ended once they stop', (t) => {
  const w = watched(t);
  assert.equal(w.feedFor(60, () => GI_MESSAGE.repeat(200), () => w.now - MIN), null);
  const lastWork = w.now;
  assert.equal(w.feedFor(30, () => GI_MESSAGE.repeat(200), () => lastWork), GI_LINE);
  assert.ok(w.now - lastWork >= 10 * MIN);
});

test('a line still being written is judged when it is whole', (t) => {
  const w = watched(t);
  const [head, tail] = [GI_LINE.slice(0, 30), GI_LINE.slice(30)];
  w.feed(`${GI_LINE}\n`);
  assert.equal(w.feedFor(30, () => `${tail}\n${`${GI_LINE}\n`.repeat(200)}${head}`), GI_LINE, 'split lines do not read as new ones');
});

test('0 turns the check off; an unset or bad setting takes the default', (t) => {
  const w = watched(t, 0);
  assert.equal(w.feedFor(60, () => GI_MESSAGE.repeat(200)), null);
  assert.equal(logLoopMinutesFor(0), 0);
  assert.equal(logLoopMinutesFor(4), 4);
  for (const bad of [undefined, -1, NaN, '5']) assert.equal(logLoopMinutesFor(bad), UNITY_LOG_LOOP_MINUTES_DEFAULT, String(bad));
});

test('the window is read from the live config', () => {
  let cfg = { unityLogLoopMinutes: 4 };
  const deps = unityBrokerConfigDeps(() => cfg);
  assert.equal(deps.logLoopMinutes(), 4);
  cfg = { unityLogLoopMinutes: 0 };
  assert.equal(deps.logLoopMinutes(), 0);
});

// ---- through the broker, with stand-in Unity processes and a window of seconds ----

const WINDOW_MIN = 2 / 60;
const RUN_TIMEOUT_SEC = 60;

/** Shell that keeps writing the line, far above the loop rate, until it is killed. */
const loopTo = (log) => `while :; do echo '${GI_LINE}' >> ${log}; sleep 0.02; done`;

function runRig(t, unityScript) {
  const home = tmp(t, 'log-loop-run-');
  const hive = path.join(home, 'hive');
  const proj = path.join(home, 'ws', 'Game');
  fs.mkdirSync(path.join(proj, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const queue = path.join(hive, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const editor = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(editor), { recursive: true });
  fs.writeFileSync(editor, unityScript, { mode: 0o755 });
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: path.join(home, 'ws'), extraDirs: [] } : null),
    notify: () => {},
    log: () => {},
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    stallCheckMs: () => 50,
    logLoopMinutes: () => WINDOW_MIN
  }));
  return async (name) => {
    const file = path.join(queue, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify({ project: proj, args: ['-quit'], timeoutSec: RUN_TIMEOUT_SEC }));
    return (await broker.handle('a1', file)).result;
  };
}

test('a broker run that only repeats one line is ended and reported as hung, naming the line', LINUX, async (t) => {
  const result = await runRig(t, `#!/bin/sh\n${loopTo('"$6"')}\n`)('loops');
  assert.equal(result.ok, false);
  assert.match(result.reason, /^hung on a repeated log line/);
  assert.ok(result.reason.includes(GI_LINE), result.reason);
  assert.equal(result.outputKept, undefined, 'its work did not finish');
});

test('a broker compile that logs and exits still passes', LINUX, async (t) => {
  const result = await runRig(t, "#!/bin/sh\nprintf 'Compiling\\nExiting batchmode successfully now!\\n' > \"$6\"\nexit 0\n")('compiles');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reason, undefined);
});

test('a run adopted after a Camp restart that only repeats one line is ended as hung too', LINUX, async (t) => {
  const root = tmp(t, 'log-loop-adopt-');
  const hive = path.join(root, 'hive');
  const resultsDir = path.join(root, 'scratch', 'w1', 'unity-results', 'req-1');
  const running = path.join(hive, 'agents', 'w1', 'unity-requests', '.running', 'req-1.json');
  for (const d of [path.dirname(running), resultsDir, path.join(root, 'proj')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(running, '{}');
  const log = path.join(resultsDir, 'unity.log');
  fs.writeFileSync(log, 'Baking Adaptive Probe Volumes\n');
  fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({
    pid: spawnSync('true').pid, start: '1', startedMs: Date.now(), timeoutSec: 3600, project: path.join(root, 'proj')
  }) + '\n');
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: root, extraDirs: [] }),
    notify: () => {},
    log: () => {},
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => [],
    killGraceSec: 0,
    logLoopMinutes: () => WINDOW_MIN
  }));
  const child = spawn('sh', ['-c', loopTo('"$2"'), 'fake-unity', '-logFile', log], { detached: true, stdio: 'ignore' });
  child.unref();
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const resultPath = path.join(resultsDir, 'result.json');
  await until(async () => { await broker.tick(); return fs.existsSync(resultPath); });
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(result.ok, false);
  assert.equal(result.adopted, true);
  assert.match(result.reason, /^hung on a repeated log line/);
  assert.match(result.reason, /adopted after a Camp restart/);
});
