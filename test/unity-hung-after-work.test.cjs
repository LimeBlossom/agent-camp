'use strict';

// Card task-20261207-unity-exit-hang: a run that finished its work (Unity logged its shutdown) and then spun with
// no log output held its slot to the full timeout and was reported failed. The broker now kills it after a short
// quiet window, keeps its output, and says so to the agent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const { spawnHeldShell } = require('../test-support/held-child.cjs');

const {
  UnityBroker, unityShutdownStarted, unityCleanBatchmodeExit, UNITY_HUNG_AFTER_WORK_MINUTES_DEFAULT, UNITY_STALL_MINUTES_DEFAULT
} = loadTs('src/main/unityBroker.ts');
const LINUX = { skip: process.platform !== 'linux' };

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitDead = async (pid, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end && alive(pid);) await new Promise((r) => setTimeout(r, 20)); return !alive(pid); };
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

// The tail of bump-ice-1's unity.log (12-07): Unity reached its shutdown, then spun at 100% CPU.
const SHUTDOWN_TAIL = [
  'Input System module state changed to: Shutdown.',
  '      Application is shutting down...',
  'Cleanup mono',
  'debugger-agent: Unable to listen on 153',
  'Memory Statistics:',
  '##utp:{"type":"MemoryLeaks","version":2,"phase":"Immediate","time":1796657327688,"processId":2}'
].join('\n');
// Card 563: the tail of webgl-release-475's unity.log, which logged a clean exit and then lingered.
const CLEAN_EXIT_TAIL = ['Build Finished, Result: Success.', SHUTDOWN_TAIL, 'Exiting batchmode successfully now!'].join('\n');
const FAILED_BUILD_TAIL = ['Build Finished, Result: Failure.', SHUTDOWN_TAIL, 'Exiting batchmode successfully now!'].join('\n');
const NONZERO_EXIT_TAIL = [SHUTDOWN_TAIL, 'Exiting batchmode successfully now!', 'Application will exit with return code 2'].join('\n');
const MID_RUN_TAIL = [
  'Start importing Assets/_Project/Materials/UIElements/FishRT.renderTexture using Guid(4baa3e36998444340acf911536a43805)',
  'Asset Pipeline Refresh (id=a0f36c1561cf3eadc9aeef53fef97231): Total: 0.078 seconds',
  '[PhysX] Initialized MultithreadedTaskDispatcher with 32 workers.'
].join('\n');

// Load-safe windows (see unity-broker-reap-r2): the quiet window dwarfs process start and scheduler gaps.
const HUNG_WINDOW_MIN = 3 / 60;
const QUIET_LONGER_THAN_WINDOW_SEC = 7;
const RUN_TIMEOUT_SEC = 30;
const EARLY_SEC = 20;

function runRig(t, unityScript, extra = {}) {
  const home = tmp('md-hung-after-work-');
  t.after(() => rmTree(home));
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const proj = path.join(ws, 'Game');
  fs.mkdirSync(path.join(proj, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const queue = path.join(hive, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, unityScript, { mode: 0o755 });
  const notes = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    stallMinutes: () => 0,
    stallCheckMs: () => 50,
    hungAfterWorkMinutes: () => HUNG_WINDOW_MIN,
    ...extra
  }));
  const run = async (name, body = {}) => {
    const f = path.join(queue, name + '.json');
    fs.writeFileSync(f, JSON.stringify({ project: proj, executeMethod: 'Game.Capture.Run', args: ['-quit'], timeoutSec: RUN_TIMEOUT_SEC, ...body }));
    const t0 = Date.now();
    const out = await broker.handle('a1', f);
    return { out, sec: (Date.now() - t0) / 1000, resDir: path.join(hive, 'agents', 'a1', 'unity-results', name) };
  };
  return { run, notes, logs };
}

// Same as below, but Unity's log also carries the lines of a clean batchmode exit (or a failed build) before it spins.
const spinsAfter = (lines) => WRITES_THEN_SPINS.replace("'Input System module state", "'" + lines + "Input System module state");

// Writes its frames, logs Unity's shutdown, records its pid, then spins at full CPU without another log line.
const WRITES_THEN_SPINS = [
  '#!/bin/sh',
  'mkdir -p "$MD_UNITY_OUT/frames"',
  'for i in 0 1 2; do echo frame > "$MD_UNITY_OUT/frames/f000$i.jpg"; done',
  'echo $$ > "$MD_UNITY_OUT/frames/.pid"',
  "printf 'Input System module state changed to: Shutdown.\\nCleanup mono\\nMemory Statistics:\\n' > \"$6\"",
  // Ends with this test process, so a killed run cannot leave it spinning.
  `while kill -0 ${process.pid} 2>/dev/null; do :; done`,
  ''
].join('\n');

test('unityShutdownStarted: true for a log that reached Unity\'s shutdown, false mid-run or empty', () => {
  assert.equal(unityShutdownStarted(SHUTDOWN_TAIL), true);
  assert.equal(unityShutdownStarted('Cleanup mono\n'), true);
  assert.equal(unityShutdownStarted('##utp:{"type":"MemoryLeaks","version":2}\n'), true);
  assert.equal(unityShutdownStarted(MID_RUN_TAIL), false);
  assert.equal(unityShutdownStarted(''), false);
  assert.equal(unityShutdownStarted('Debug.Log: Cleanup mono happens later\n'), false, 'only the line Unity writes itself counts');
});

test('unityCleanBatchmodeExit: needs the success exit line and no failed build or nonzero exit', () => {
  assert.equal(unityCleanBatchmodeExit(CLEAN_EXIT_TAIL), true);
  assert.equal(unityCleanBatchmodeExit(SHUTDOWN_TAIL), false, 'shutdown with no success line');
  assert.equal(unityCleanBatchmodeExit(FAILED_BUILD_TAIL), false);
  assert.equal(unityCleanBatchmodeExit(NONZERO_EXIT_TAIL), false);
  assert.equal(unityCleanBatchmodeExit(''), false);
});

test('the hung-after-work window defaults to 2 minutes, far below the generic stall window', () => {
  assert.equal(UNITY_HUNG_AFTER_WORK_MINUTES_DEFAULT, 2);
  assert.ok(UNITY_HUNG_AFTER_WORK_MINUTES_DEFAULT < UNITY_STALL_MINUTES_DEFAULT);
});

test('a run that logs its shutdown then spins is killed early as "hung after work; output kept"', LINUX, async (t) => {
  const h = runRig(t, WRITES_THEN_SPINS);
  const { out, sec, resDir } = await h.run('bump1');
  assert.ok(sec < EARLY_SEC, `killed after ${sec}s, not near its ${RUN_TIMEOUT_SEC}s timeout`);
  const pid = Number(fs.readFileSync(path.join(resDir, 'frames', '.pid'), 'utf8'));
  assert.equal(await waitDead(pid), true, 'the spinning process is gone');
  assert.match(out.result.reason, /^hung after work; output kept/);
  assert.equal(out.result.outputKept, true);
  for (const f of ['frames/f0000.jpg', 'frames/f0001.jpg', 'frames/f0002.jpg']) assert.ok(out.result.outputs.includes(f), f);
  const saved = JSON.parse(fs.readFileSync(path.join(resDir, 'result.json'), 'utf8'));
  assert.equal(saved.outputKept, true);
  assert.match(saved.reason, /^hung after work; output kept/);
  const run = h.logs.find((e) => e.kind === 'unity-run');
  assert.match(run.reason, /^hung after work/);
});

test('the agent is told its output exists, with the results folder, not that the run failed', LINUX, async (t) => {
  const h = runRig(t, WRITES_THEN_SPINS);
  const { resDir } = await h.run('bump2');
  const mail = h.notes.filter((n) => n.id === 'a1' && /bump2/.test(n.subject));
  assert.equal(mail.length, 1);
  assert.match(mail[0].subject, /hung after work; output kept/);
  assert.doesNotMatch(mail[0].subject, /failed/);
  assert.ok(mail[0].body.includes(resDir), mail[0].body);
  assert.match(mail[0].body, /f0000\.jpg/);
});

test('a run that logged a clean batchmode exit then lingers is killed but reported ok, with a note', LINUX, async (t) => {
  const h = runRig(t, spinsAfter('Build Finished, Result: Success.\\n') .replace("Memory Statistics:\\n'", "Memory Statistics:\\nExiting batchmode successfully now!\\n'"));
  const { out, resDir } = await h.run('lingers-ok');
  const pid = Number(fs.readFileSync(path.join(resDir, 'frames', '.pid'), 'utf8'));
  assert.equal(await waitDead(pid), true, 'the lingering process is gone');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(out.result.outputKept, undefined);
  assert.match(out.result.reason, /exited batchmode successfully but the process lingered .*killed/);
  assert.match(h.notes[0].subject, /finished/);
});

test('a run that logged a failed build then lingers stays failed as hung after work', LINUX, async (t) => {
  const h = runRig(t, spinsAfter('Build Finished, Result: Failure.\\n').replace("Memory Statistics:\\n'", "Memory Statistics:\\nExiting batchmode successfully now!\\n'"));
  const { out } = await h.run('lingers-failed');
  assert.equal(out.result.ok, false);
  assert.match(out.result.reason, /^hung after work; output kept/);
});

test('a quiet run that has not logged its shutdown is not killed by the hung-after-work window', LINUX, async (t) => {
  const script = `#!/bin/sh\nprintf '${MID_RUN_TAIL.replace(/'/g, '')}\\n' > "$6"\nsleep ${QUIET_LONGER_THAN_WINDOW_SEC}\nexit 0\n`;
  const h = runRig(t, script);
  const { out } = await h.run('quiet1');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(out.result.outputKept, undefined);
});

test('a run that logs its shutdown and exits on its own is a plain success', LINUX, async (t) => {
  const script = "#!/bin/sh\nprintf 'Cleanup mono\\nMemory Statistics:\\n' > \"$6\"\nexit 0\n";
  const h = runRig(t, script);
  const { out } = await h.run('clean1');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(out.result.reason, undefined);
});

test('0 disables the hung-after-work kill: the run is left to its timeout', LINUX, async (t) => {
  const h = runRig(t, WRITES_THEN_SPINS, { hungAfterWorkMinutes: () => 0 });
  const { out, resDir } = await h.run('off1', { timeoutSec: 6 });
  assert.match(out.result.reason, /^timed out after 6s/);
  const pid = Number(fs.readFileSync(path.join(resDir, 'frames', '.pid'), 'utf8'));
  assert.equal(await waitDead(pid), true);
});

// Send-back 1, point 1: a run whose card holds the Unity wait reports on the card; that entry must name the folder.
test('a hung run whose card holds the wait gets a jobResult that says its work finished and names the results folder', LINUX, async (t) => {
  const entries = [];
  const h = runRig(t, WRITES_THEN_SPINS, {
    card: (id) => (id === 'c1' ? { id: 'c1', assignee: 'a1', status: 'blocked', openBrokerRequest: true } : null),
    jobResult: (agentId, cardId, entry) => { entries.push({ agentId, cardId, entry }); return 'applied'; }
  });
  const { out, resDir } = await h.run('bump-card', { cardId: 'c1' });
  assert.equal(out.result.outputKept, true);
  assert.equal(entries.length, 1, 'the result went to the card');
  const { summary } = entries[0].entry;
  assert.match(summary, /^Unity request bump-card hung after work; output kept/);
  assert.doesNotMatch(summary, /failed/);
  assert.ok(summary.includes(resDir), `summary names ${resDir}: ${summary}`);
  assert.equal(h.notes.length, 0, 'a carded result sends no mail');
});

test('a hung run whose card cannot take its result is mailed, and the still-blocked line names the results folder', LINUX, async (t) => {
  const h = runRig(t, WRITES_THEN_SPINS, {
    card: (id) => (id === 'c2' ? { id: 'c2', assignee: 'a1', status: 'blocked', openBrokerRequest: true } : null),
    jobResult: () => 'not-applied'
  });
  const { resDir } = await h.run('bump-unheld', { cardId: 'c2' });
  const mail = h.notes.find((n) => n.subject.includes('bump-unheld'));
  assert.ok(mail, 'the agent is mailed');
  const blocked = mail.body.split('\n').find((l) => l.startsWith('Card c2 is still blocked'));
  assert.ok(blocked, mail.body);
  assert.ok(blocked.includes(resDir), `blocked line names ${resDir}: ${blocked}`);
});

// Send-back 1, point 2: a run adopted after a Camp restart that logs its shutdown then goes quiet is hung after work too.
async function adoptedHungRun(t, logText, args) {
  const { spawn, spawnSync } = require('node:child_process');
  const root = tmp('unity-hung-adopt-');
  t.after(() => rmTree(root));
  const hive = path.join(root, 'hive');
  const agentDir = path.join(hive, 'agents', 'w1');
  const resultsDir = path.join(root, 'scratch', 'w1', 'unity-results', 'req-1');
  const running = path.join(agentDir, 'unity-requests', '.running', 'req-1.json');
  fs.mkdirSync(path.dirname(running), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'proj'), { recursive: true });
  fs.writeFileSync(running, JSON.stringify(args ? { args } : {}));
  const log = path.join(resultsDir, 'unity.log');
  fs.writeFileSync(log, logText);
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(log, old, old);
  fs.writeFileSync(path.join(resultsDir, 'owner.json'), JSON.stringify({
    pid: spawnSync('true').pid, start: '1', startedMs: Date.now() - 10 * 60_000, timeoutSec: 7200, project: path.join(root, 'proj')
  }) + '\n');
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: () => ({ unity: true, cwd: root, extraDirs: [] }),
    notify: () => {},
    log: () => {},
    resultsRoot: () => path.join(root, 'scratch'),
    unityProcesses: () => [],
    killGraceSec: 0,
    stallMinutes: () => 60,
    hungAfterWorkMinutes: () => 1
  }));
  const child = spawnHeldShell(['fake-unity', '-logFile', log], { detached: true });
  child.unref();
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const result = () => { try { return JSON.parse(fs.readFileSync(path.join(resultsDir, 'result.json'), 'utf8')); } catch { return null; } };
  await broker.tick();
  assert.equal(await waitDead(child.pid, 3000), true, 'the hung adopted run was signalled well inside its 60-minute stall window');
  for (let i = 0; i < 150 && !result(); i++) { await broker.tick(); if (!result()) await new Promise((r) => setTimeout(r, 20)); }
  const res = result();
  assert.ok(res, 'the adopted run has a result');
  return res;
}


test('an adopted run that logged its shutdown and went quiet is killed as hung after work, output kept', LINUX, async (t) => {
  const res = await adoptedHungRun(t, SHUTDOWN_TAIL);
  assert.equal(res.ok, false);
  assert.equal(res.adopted, true);
  assert.equal(res.outputKept, true);
  assert.match(res.reason, /^hung after work; output kept/);
});

test('an adopted run whose log shows a clean batchmode exit before the hang kill is ok, with a note', LINUX, async (t) => {
  const res = await adoptedHungRun(t, CLEAN_EXIT_TAIL);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.adopted, true);
  assert.equal(res.outputKept, undefined);
  assert.match(res.reason, /exited batchmode successfully but the process lingered .*killed/);
});

test('an adopted -runTests run with a clean exit line but no results.xml is failed, not ok', LINUX, async (t) => {
  const res = await adoptedHungRun(t, CLEAN_EXIT_TAIL, ['-runTests', '-batchmode']);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.reason, /no results\.xml was written/);
  assert.match(res.reason, /adopted/);
});

test('an adopted run whose log shows a failed build before the hang kill stays failed', LINUX, async (t) => {
  const res = await adoptedHungRun(t, FAILED_BUILD_TAIL);
  assert.equal(res.ok, false);
  assert.match(res.reason, /^hung after work; output kept/);
});
