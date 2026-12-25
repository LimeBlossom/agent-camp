'use strict';
// Card deflake-agent-session-sweep-my2aq0d0: in the middle of an execve the kernel shows a process's environment and command
// line as empty, so a single read takes a live process for one with no identity. Every reader of them is covered here; the
// sweep's own two cases are in agent-session-sweep.test.cjs. test-support/mid-exec.cjs fakes the window.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { midExec } = require('../test-support/mid-exec.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { ownerWatchSource, ownerWaitShell } = require('../test-support/owner-watch.cjs');
const { until } = require('../test-support/wait.cjs');

const linux = { skip: process.platform !== 'linux' && 'linux only: reads /proc' };
const { AgentSessions } = loadTs('src/main/agentSession.ts');
const { createAgentJobManager } = loadTs('src/main/agentJobs.ts');
const { execGateJob } = loadTs('src/main/gateJob.ts');
const { inGateScope } = loadTs('src/main/agentScope.ts');
const { killProcessesOf } = loadTs('src/main/suiteOrphans.ts');

/** The pass limit of one scan (procEnviron.ts), so the reads of one process that never settles. */
const SCAN_PASSES = 150;
const CPU_WEIGHT = 500;
/** execGateJob requires a step limit; no test here is meant to reach it. */
const STEP = { timeoutMs: 60_000 };
const UP = `process.stdout.write('up'); ${ownerWatchSource()}`;

const alive = (pid) => { try { return !/^\d+ \(.*\) [ZX]/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
const pidIn = (file) => { try { return Number(fs.readFileSync(file, 'utf8')); } catch { return 0; } };
const kill = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };
const listing = () => new AgentSessions({ hiveRoot: '/nowhere', ledgerFile: '/nowhere/sessions.json', log: () => {} });

/** A child that has finished its exec: it is running its own code. */
async function running(t, env = {}) {
  const child = spawn(process.execPath, ['-e', UP], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  return child.pid;
}

function fake(t, opts) {
  const faked = midExec(opts);
  t.after(faked.restore);
  return faked;
}

test('a process in the middle of an exec is never listed without its environment or command line', linux, async (t) => {
  const emptyReads = 20;
  const calls = 3;
  const pid = await running(t, { AGENT_ID: 'looper' });
  const faked = fake(t, { pids: [pid], reads: emptyReads, pause: 'none' });
  const sessions = listing();
  for (let call = 0; call < calls; call++) {
    const [row] = sessions.procs([pid]);
    assert.ok(row, 'listed');
    assert.equal(row.env.AGENT_ID, 'looper');
    assert.ok(row.args, 'its command line');
  }
  // The first call reads through the window to the first full read; each later call reads once.
  assert.equal(faked.reads(pid), emptyReads + calls);
  assert.equal(faked.reads(pid, 'cmdline'), emptyReads + calls);
});

test('equal environment start and end with no code end yet is read again', linux, async (t) => {
  const sessions = listing();
  const notPermitted = { end_code: '1', arg_start: '0', arg_end: '0', env_start: '0', env_end: '0' };
  for (const stat of [undefined, notPermitted]) {
    const pid = await running(t, { AGENT_ID: 'a' });
    const faked = midExec({ pids: [pid], reads: 2, stat, pause: 'none' });
    try {
      const [row] = sessions.procs([pid]);
      assert.equal(row.env.AGENT_ID, 'a');
      assert.equal(faked.reads(pid), 3);
    } finally { faked.restore(); }
  }
});

test('a process that cannot be read or has no environment is never waited on', linux, async (t) => {
  const sessions = listing();
  const bare = await running(t);
  const counting = midExec({ pids: [], pause: 'none' });
  try {
    assert.deepEqual(sessions.procs([bare]).map((r) => [r.pid, r.env]), [[bare, {}]]);
    assert.equal(counting.pauses(), 0);
  } finally { counting.restore(); }
  for (const [error, listed] of [['EACCES', 1], ['EPERM', 1], ['ENOENT', 0], ['ESRCH', 0]]) {
    const pid = await running(t, { AGENT_ID: 'a' });
    const faked = midExec({ pids: [pid], error, pause: 'none' });
    try {
      const rows = sessions.procs([pid]);
      assert.equal(rows.length, listed, error);
      if (listed) assert.deepEqual(rows[0].env, {}, error);
      assert.equal(faked.pauses(), 0, error);
    } finally { faked.restore(); }
  }
});

test('processes that never settle share one pass limit per scan', linux, async (t) => {
  const pids = [await running(t), await running(t), await running(t)];
  const faked = fake(t, { pids, pause: 'none' });
  assert.equal(listing().procs(pids).length, pids.length);
  assert.deepEqual(pids.map((pid) => faked.reads(pid)), pids.map(() => SCAN_PASSES));
  assert.equal(faked.pauses(), SCAN_PASSES - 1);
});

test('an environment longer than the first read buffer is read whole', linux, async (t) => {
  const long = { A: 'a'.repeat(100_000), B: 'b'.repeat(100_000) };
  const pid = await running(t, long);
  const [row] = listing().procs([pid]);
  assert.deepEqual([row.env.A, row.env.B], [long.A, long.B]);
});

test('no code in src/main reads a proc environ except through procEnviron', () => {
  const main = path.join(__dirname, '..', 'src', 'main');
  const code = (f) => fs.readFileSync(path.join(main, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, ' ');
  const readers = fs.readdirSync(main, { recursive: true })
    .filter((f) => f.endsWith('.ts') && f !== 'procEnviron.ts' && /environ['"`]/.test(code(f)));
  assert.deepEqual(readers, []);
});

/** A gate step that leaves one process in its own session, writes its pid once that runs, then ends or hangs. */
function leaving(t, { hang }) {
  const pidFile = path.join(makeTempDir(t, 'md-mid-exec-'), 'child.pid');
  const source = `
const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(UP)}], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
c.stdout.once('data', () => {
  require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  ${hang ? ownerWatchSource() : 'process.exit(0);'}
});`;
  const pid = () => pidIn(pidFile);
  let seen = 0;
  t.after(() => { if (seen) kill(seen); });
  return { command: inGateScope(process.execPath, ['-e', source], CPU_WEIGHT), pid, pids: () => { seen ||= pid(); return [seen]; } };
}

function errors(t) {
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  return lines;
}

const unreadLine = (pid) => new RegExp(`could not be read, may still be running: .*\\b${pid}\\b`);

test('the gate reap keeps scanning while a process is mid-exec and kills it once it reads', linux, async (t) => {
  const step = leaving(t, { hang: false });
  fake(t, { pids: step.pids, reads: 3 });
  await execGateJob(step.command, STEP);
  assert.ok(step.pid(), 'the child was started');
  assert.equal(alive(step.pid()), false);
});

test('a run process still mid-exec at the last reap pass is named in the still-alive log', linux, async (t) => {
  const step = leaving(t, { hang: false });
  fake(t, { pids: step.pids });
  const lines = errors(t);
  await execGateJob(step.command, STEP);
  assert.ok(lines.some((l) => unreadLine(step.pid()).test(l)), lines.join('\n'));
});

test('an aborted run kills a process that is mid-exec at the abort scan', linux, async (t) => {
  const step = leaving(t, { hang: true });
  const gate = new AbortController();
  const ended = assert.rejects(execGateJob(step.command, { ...STEP, signal: gate.signal }), /aborted/);
  await until(() => step.pid());
  fake(t, { pids: step.pids, reads: 3 });
  const signals = t.mock.method(process, 'kill');
  gate.abort();
  const sent = signals.mock.calls.some((c) => c.arguments[0] === step.pid() && c.arguments[1] === 'SIGKILL');
  await ended;
  assert.equal(sent, true, 'killed by the abort itself, not by the reap after it');
});

test('an abort scan names a run process it could never read', linux, async (t) => {
  const step = leaving(t, { hang: true });
  const gate = new AbortController();
  const ended = assert.rejects(execGateJob(step.command, { ...STEP, signal: gate.signal }), /aborted/);
  await until(() => step.pid());
  fake(t, { pids: step.pids, pause: 'none' });
  const lines = errors(t);
  gate.abort();
  const atAbort = [...lines];
  await ended;
  assert.ok(atAbort.some((l) => unreadLine(step.pid()).test(l)), atAbort.join('\n'));
});

/** A job manager that sees one process, a job agent `id` left behind, and reads its marker for real. */
function jobs(pid) {
  return createAgentJobManager({
    liveRoots: () => new Map(),
    selfPid: -1,
    snapshot: () => ({ entries: [{ pid, ppid: 1, pgid: pid, state: 'S', starttimeTicks: 1, argv: ['server'] }], uptimeSec: 1000, nowMs: Date.now() })
  });
}

test('a job read in the middle of an exec is adopted on that same scan', linux, async (t) => {
  const pid = await running(t, { AGENT_ID: 'mid-exec-agent' });
  const manager = jobs(pid);
  fake(t, { pids: [pid], reads: 2, pause: 'none' });
  manager.adoptOrphans();
  assert.equal(manager.sync()['mid-exec-agent']?.length, 1);
});

test('a job still mid-exec at the pass limit is skipped for that scan and adopted on the next', linux, async (t) => {
  const pid = await running(t, { AGENT_ID: 'mid-exec-agent' });
  const manager = jobs(pid);
  const faked = fake(t, { pids: [pid], reads: SCAN_PASSES, pause: 'none' });
  manager.adoptOrphans();
  assert.equal(faked.reads(pid), SCAN_PASSES);
  assert.equal(manager.sync()['mid-exec-agent'], undefined);
  manager.adoptOrphans();
  assert.equal(manager.sync()['mid-exec-agent']?.length, 1);
});

test('a suite stray caught mid-exec is killed once it can be read', linux, async (t) => {
  const dir = makeTempDir(t, 'md-mid-exec-stray-');
  const pid = await running(t, { STRAY_HOME: path.join(dir, 'home') });
  fake(t, { pids: [pid], reads: 3 });
  killProcessesOf([dir]);
  assert.equal(alive(pid), false);
});
