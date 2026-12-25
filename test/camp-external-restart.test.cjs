'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const TOKEN = 'a'.repeat(32);

test('a forced restart preserves the live agent as dormant via the hive lifecycle', async t => {
  const { recoverExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'external-restart-hive-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushCommits(); rmTree(home); });
  await hive.ensureAgent({ id: 'live', name: 'Live worker', cwd: home });
  await hive.ensureAgent({ id: 'retired', name: 'Retired worker', cwd: home });
  hive.setArchived('retired', true, { caller: 'card-close', reason: 'test fixture' });
  const request = path.join(home, 'camp-external-restart.json');
  fs.writeFileSync(request, JSON.stringify({ pid: process.pid - 1, token: TOKEN }));

  const recovered = recoverExternalRestart(request, process.pid, hive.registry().agents,
    ids => hive.setDormancy({ dormant: ids, archived: [] }, { caller: 'beat:dormancy-plan', reason: 'test fixture' }), TOKEN);

  assert.deepEqual(recovered, ['live']);
  assert.equal(hive.registry().agents.live.dormant, true);
  assert.equal(hive.registry().agents.live.archived, false);
  assert.equal(hive.registry().agents.retired.archived, true);
  assert.equal(fs.existsSync(request), false);
});

test('a request is consumed only by the launch holding its token', async t => {
  const { recoverExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'external-restart-token-'));
  const hive = new HiveManager(() => home);
  t.after(async () => { await hive.flushCommits(); rmTree(home); });
  await hive.ensureAgent({ id: 'live', name: 'Live worker', cwd: home });
  const request = path.join(home, 'camp-external-restart.json');
  const parked = [];
  const attempt = (pid, token) => recoverExternalRestart(request, pid, hive.registry().agents, ids => parked.push(...ids), token);

  fs.writeFileSync(request, JSON.stringify({ pid: process.pid, token: TOKEN }));
  assert.deepEqual(attempt(process.pid, 'c'.repeat(32)), [], 'same pid, other token');
  assert.deepEqual(attempt(process.pid + 1, undefined), [], 'ordinary launch with no token');
  assert.deepEqual(parked, []);
  assert.equal(fs.existsSync(request), true);
  assert.equal(hive.registry().agents.live.dormant ?? false, false);
});

test('the old main receives a headless request published by atomic rename', async t => {
  const { watchExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'external-restart-watch-'));
  const request = path.join(home, 'camp-external-restart.json');
  let quit;
  const received = new Promise(resolve => { quit = resolve; });
  const watcher = watchExternalRestart(request, process.pid, quit);
  t.after(() => { watcher.close(); rmTree(home); });
  const temp = path.join(home, 'temp');
  fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, token: TOKEN }));
  fs.renameSync(temp, request);
  const watchdog = setTimeout(() => quit('missed request'), 1000);
  try { assert.deepEqual(await received, { pid: process.pid, token: TOKEN }); }
  finally { clearTimeout(watchdog); }
});

test('a headless request holds the lanes and waits for the batch gate before it quits', async () => {
  const { drainForExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const steps = [];
  let finishGate;
  const gate = new Promise(resolve => { finishGate = resolve; });
  const done = drainForExternalRestart({
    token: TOKEN, capMs: 1500,
    hold: () => steps.push('hold'), release: () => steps.push('release'),
    drain: () => { steps.push('drain'); return gate; },
    log: row => steps.push(row),
    quit: () => steps.push('quit')
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steps, ['hold', { kind: 'external-restart-drain', token: TOKEN, capMs: 1500 }, 'drain']);
  finishGate({ capped: false });
  await done;
  assert.deepEqual(steps.slice(3), [{ kind: 'external-restart-drained', token: TOKEN, capped: false }, 'quit']);
});

test('a headless request still quits when the drain throws', async () => {
  const { drainForExternalRestart } = loadTs('src/main/campExternalRestart.ts');
  const steps = [];
  await assert.rejects(drainForExternalRestart({
    token: TOKEN, capMs: 1500, hold: () => {}, release: () => {}, log: () => {},
    drain: () => Promise.reject(new Error('gate state unreadable')),
    quit: () => steps.push('quit')
  }), /gate state unreadable/);
  assert.deepEqual(steps, ['quit']);
});

// A wedged fixture must fail the gate, not hang it. This is a ceiling the passing run (about a second)
// never nears, and it sits under the gate's 120 s file cap; the suite's own reaps carry no deadline.
const SUITE_HANG_CEILING_MS = 100000;
const SUITE_FILE = 'test-support/camp-external-restart.py';

function runSuite(args) {
  // A killed Python never runs its own cleanup, so its temp folders go in one this process removes.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-restart-'));
  try {
    return spawnSync('python3', ['-B', ...args], {
      cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: SUITE_HANG_CEILING_MS, killSignal: 'SIGKILL', env: { ...process.env, TMPDIR: tmp }
    });
  } finally { rmTree(tmp); }
}

test('a killed fixture suite leaves no folder in the test file temp root', () => {
  const strays = () => fs.readdirSync(os.tmpdir()).filter((name) => /^tmp\w{8}$/.test(name));
  const before = strays();
  const result = runSuite(['-c', 'import os, signal, tempfile; d = tempfile.TemporaryDirectory(); os.kill(os.getpid(), signal.SIGKILL)']);
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.deepEqual(strays().filter((name) => !before.includes(name)), []);
});

test('external command exercises isolated process groups, start proof and failure diagnostics', () => {
  const result = runSuite([SUITE_FILE]);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /Ran 30 tests/);
});

// Under load a fixture reap with a 2 s wait(timeout=) raised TimeoutExpired (about 1 run in 3 on a
// 48-copy, 150-burner machine). Run the suite with any timed Popen.wait from the suite file made fatal,
// whatever its spelling, so a deadline cannot come back.
const NO_TIMED_REAP = [
  'import runpy, subprocess, sys',
  'real = subprocess.Popen.wait',
  'def wait(self, timeout=None):',
  '    if timeout is not None and sys._getframe(1).f_code.co_filename.endswith("camp-external-restart.py"):',
  '        raise AssertionError("timed reap in the suite: wait(timeout=%r)" % (timeout,))',
  '    return real(self, timeout)',
  'subprocess.Popen.wait = wait',
  `runpy.run_path(${JSON.stringify(SUITE_FILE)}, run_name="__main__")`
].join('\n');

test('the external-restart suite reaps its fixtures without a wall-clock deadline', () => {
  const result = runSuite(['-c', NO_TIMED_REAP]);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /Ran 30 tests/);
});

// Popen returns while the exec is still finishing, and /proc/<pid>/environ reads empty until it is done
// (1 failed gate run in the field). This replays that window by state, not by timer: the first reads of
// every environ file come back empty, so a fixture that does not wait for the exec cannot be matched to its image.
const EMPTY_ENVIRON_READS = 5;
const ENVIRON_NOT_YET_EXECED = [
  'import pathlib, runpy',
  'real = pathlib.Path.read_bytes',
  'seen = {}',
  'def read_bytes(self):',
  '    if self.name == "environ" and self.parent.parent == pathlib.Path("/proc"):',
  '        seen[self] = seen.get(self, 0) + 1',
  `        if seen[self] <= ${EMPTY_ENVIRON_READS}: return b""`,
  '    return real(self)',
  'pathlib.Path.read_bytes = read_bytes',
  `runpy.run_path(${JSON.stringify(SUITE_FILE)}, run_name="__main__")`
].join('\n');

test('the external-restart suite waits for the fixture exec before it reads environ', () => {
  const result = runSuite(['-c', ENVIRON_NOT_YET_EXECED]);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /Ran 30 tests/);
});

test('Camp starts its crash guard outside its own scope and hears when the guard fails', async t => {
  const { startCrashGuard } = loadTs('src/main/campCrashGuard.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-guard-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'systemd-run'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${home}/argv'\nexit 2\n`, { mode: 0o755 });
  const log = path.join(home, 'log.jsonl');
  fs.writeFileSync(log, 'x'.repeat(37));
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; rmTree(home); });
  const alive = setInterval(() => {}, 1000); // the guard is unref'd, so it does not hold this process open
  t.after(() => clearInterval(alive));
  const reason = await new Promise(resolve => startCrashGuard({ pid: 4242, log, installDir: home, script: '/repo/camp-restart', onFailure: resolve }));
  assert.match(reason, /camp-restart ended \(2\)/);
  assert.deepEqual(fs.readFileSync(path.join(home, 'argv'), 'utf8').trim().split('\n'),
    ['--user', '--scope', '--collect', '--slice=camp-ui.slice', '-q', '/repo/camp-restart', '--after-crash', '4242', '37']);
});
