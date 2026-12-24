'use strict';

// Two fake Unity processes outlived the merge-suite runs that started them by 18 hours. Each led its own session, so the
// group kill missed it, and the orphan check lives in tools/run-suite.cjs, which the gate does not use. load-ts turns systemd
// scopes off, so this file proves the tag reap; gate-job-scope.test.cjs proves the scope kill.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');
const { ownerWatchSource, ownerWaitShell } = require('../test-support/owner-watch.cjs');
const { until, untilSync } = require('../test-support/wait.cjs');

const { runSnapshot } = loadTs('src/main/campMergeSuite.ts');
const { inGateScope } = loadTs('src/main/agentScope.ts');

const ROOT = path.join(__dirname, '..');
const LINUX = { skip: process.platform !== 'linux' };
const CPU_WEIGHT = 500;
const SYNC_POLLS = 250;
/** False once the process has exited, also while it waits to be reaped (a zombie has no command line). */
const running = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`).length > 0; } catch { return false; } };
const pidIn = (file) => { try { return Number(fs.readFileSync(file, 'utf8')); } catch { return 0; } };

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

/** A repo whose one test starts a child in its own session, records its pid, then ends as `ending` says. Both leave when this test process does. */
function leakyRepo(t, ending) {
  const dir = makeTempDir(t, 'md-gate-survivors-');
  const repo = path.join(dir, 'repo');
  const pidFile = path.join(dir, 'child.pid');
  git('init', '-q', '-b', 'main', repo);
  for (const folder of ['test', 'test-support']) fs.mkdirSync(path.join(repo, folder));
  fs.copyFileSync(path.join(ROOT, 'test-support', 'tmp-cleanup.cjs'), path.join(repo, 'test-support', 'tmp-cleanup.cjs'));
  fs.writeFileSync(path.join(repo, 'test', 'leaky.test.cjs'), `
const fs = require('node:fs');
require('node:test')('starts a child in its own session', async () => {
  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(ownerWatchSource())}], { detached: true, stdio: 'ignore' });
  child.unref();
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  ${ending}
});
`);
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'leaky');
  return { repo, head: git('-C', repo, 'rev-parse', 'HEAD'), childPid: () => pidIn(pidFile) };
}

const HANG = `${ownerWatchSource()} await new Promise(() => {});`;

test('an aborted merge suite leaves no child alive that opened its own session', LINUX, async (t) => {
  const f = leakyRepo(t, HANG);
  const gate = new AbortController();
  const ended = assert.rejects(runSnapshot(process.execPath, f.repo, f.head, {}, gate.signal), /aborted/);
  await until(() => f.childPid());
  assert.equal(running(f.childPid()), true, 'the child was up before the abort');
  gate.abort();
  await ended;
  assert.equal(running(f.childPid()), false);
});

test('the abort itself kills the child, before anything awaits it: a capped quit exits right after', LINUX, async (t) => {
  const f = leakyRepo(t, HANG);
  const gate = new AbortController();
  const ended = assert.rejects(runSnapshot(process.execPath, f.repo, f.head, {}, gate.signal), /aborted/);
  await until(() => f.childPid());
  gate.abort();
  let polls = 0;
  untilSync(() => !running(f.childPid()) || ++polls > SYNC_POLLS);
  const survived = running(f.childPid());
  await ended;
  assert.equal(survived, false);
});

for (const [name, ending, failed] of [['green', '', 0], ['red', "throw new Error('red');", 1]]) {
  test(`a ${name} merge suite leaves no child alive that opened its own session`, LINUX, async (t) => {
    const f = leakyRepo(t, ending);
    const run = await runSnapshot(process.execPath, f.repo, f.head, {});
    assert.equal(run.failures.length, failed);
    assert.ok(f.childPid(), 'the child was started');
    assert.equal(running(f.childPid()), false);
  });
}

test('a timed-out gate step leaves no child alive that opened its own session, and spares one it did not start', LINUX, async (t) => {
  const { execGateJob } = loadTs('src/main/gateJob.ts');
  const dir = makeTempDir(t, 'md-gate-timeout-');
  const waiter = (name) => {
    const pidFile = path.join(dir, `${name}.pid`);
    const script = path.join(dir, `${name}.sh`);
    fs.writeFileSync(script, `echo $$ > '${pidFile}'\n${ownerWaitShell()}\n`);
    return { command: `setsid sh '${script}' > /dev/null 2>&1 &`, pid: () => pidIn(pidFile) };
  };
  const stranger = waiter('stranger');
  spawnSync('sh', ['-c', stranger.command]);
  await until(() => stranger.pid());
  // Read now: makeTempDir's hook deletes the pid file before this one runs, and kill(0) would take the whole test run down.
  const strangerPid = stranger.pid();
  t.after(() => { try { process.kill(strangerPid, 'SIGKILL'); } catch { /* gone */ } });
  const mine = waiter('mine');
  await assert.rejects(execGateJob(inGateScope('sh', ['-c', `${mine.command} wait`], CPU_WEIGHT), { timeoutMs: 5000 }), (e) => e.killed === true && !e.aborted);
  assert.ok(mine.pid(), 'the child was started');
  assert.equal(running(mine.pid()), false);
  assert.equal(running(strangerPid), true);
});

test('main-process code runs a process group only through execGateJob, which cleans up after it', () => {
  const main = path.join(ROOT, 'src', 'main');
  const callers = fs.readdirSync(main, { recursive: true }).filter((f) => f.endsWith('.ts') && /\bexecInGroup\(/.test(fs.readFileSync(path.join(main, f), 'utf8')));
  assert.deepEqual(callers.sort(), ['gateJob.ts', 'jobDeadline.ts']);
});
