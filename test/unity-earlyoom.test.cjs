'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const { earlyoomGuardGb, queuedPathOf, unityPidsUnder } = loadTs('src/main/unityEarlyoom.ts');

const MEMINFO = 'MemTotal:       49026304 kB\nMemAvailable:   8388608 kB\n';
const ARGS = '/usr/bin/earlyoom -r 3600 -m 12,9 -s 100,100 --prefer Unity'.split(' ');
const near = (got, want) => assert.ok(Math.abs(got - want) < 0.01, `${got} != ${want}`);

test('the guard line is read from the running earlyoom command', () => {
  near(earlyoomGuardGb(ARGS, MEMINFO), 5.61);
  near(earlyoomGuardGb(['earlyoom', '-m20,10'], MEMINFO), 9.35);
  near(earlyoomGuardGb(['earlyoom', '-M', '2097152'], MEMINFO), 2);
  near(earlyoomGuardGb(['earlyoom', '-m', '12', '-M', '2097152'], MEMINFO), 2);
});

test('with no -m, earlyoom\'s own 10% applies; with no earlyoom, the safe default', () => {
  near(earlyoomGuardGb(['earlyoom', '-r', '60'], MEMINFO), 4.68);
  near(earlyoomGuardGb(null, MEMINFO), 5.61);
  assert.equal(earlyoomGuardGb(ARGS, 'MemAvailable: 1 kB\n'), 0);
});

test('a claimed request goes back one folder up', () => {
  assert.equal(queuedPathOf('/h/agents/a1/unity-requests/.running/r.json'), '/h/agents/a1/unity-requests/r.json');
});

// bwrap --unshare-pid renumbers processes inside the sandbox only; /proc here and earlyoom both see host pids.
test('a run\'s Unity pids are those named Unity under its process group', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-pids-'));
  t.after(() => rmTree(dir));
  const bin = path.join(dir, 'Unity');
  fs.copyFileSync('/bin/sleep', bin);
  fs.chmodSync(bin, 0o755);
  const child = spawn('sh', ['-c', `"${bin}" 300; true`], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  await until(() => (unityPidsUnder([child.pid]) ?? []).length === 1);
  assert.notEqual(unityPidsUnder([child.pid])[0], child.pid, 'the shell is not a Unity');
  process.kill(-child.pid, 'SIGKILL');
  await until(() => unityPidsUnder([child.pid]) === null);
});
