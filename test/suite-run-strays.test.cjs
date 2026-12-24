'use strict';
// A process in its own session with a scrubbed environment escapes the group kill, the session check and the CAMP_TEST_RUN tag.
// One such stand-in for Unity used a whole core for hours. The runner finds it by the run's own folder, however the run ends.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { until } = require('../test-support/wait.cjs');

const RUNNER = path.join(__dirname, '..', 'tools', 'run-suite.cjs');
const alive = (pid) => { try { return !/^\d+ \(.*\) [ZX]/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };

/** Starts a run whose test launches a script from its own temp folder: own session, env {}. Resolves once that script is up. */
async function start(t, { hang }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strays-'));
  t.after(() => rmTree(dir));
  const pidFile = path.join(dir, 'pid');
  const file = path.join(dir, 'stray.test.cjs');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  fs.writeFileSync(file, `
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
require('node:test')('leaves a stray', () => {
  const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-')), 'Unity');
  fs.writeFileSync(fake, '#!/bin/sh\\nwhile kill -0 ${process.pid} 2>/dev/null; do sleep 1; done\\n', { mode: 0o755 });
  const c = require('node:child_process').spawn(fake, [], { detached: true, stdio: 'ignore', env: {} });
  c.unref();
  fs.writeFileSync(${JSON.stringify(pidFile + '.part')}, JSON.stringify([c.pid, os.tmpdir()]));
  fs.renameSync(${JSON.stringify(pidFile + '.part')}, ${JSON.stringify(pidFile)});
  ${hang ? 'setInterval(() => {}, 1000); return new Promise(() => {});' : ''}
});
`);
  const run = spawn(process.execPath, [RUNNER, file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: tmp, NODE_TEST_CONTEXT: undefined, CAMP_TMPDIR: undefined } });
  let out = '';
  for (const s of [run.stdout, run.stderr]) s.on('data', (d) => { out += d; });
  const closed = new Promise((r) => run.on('close', r));
  await until(() => fs.existsSync(pidFile));
  const [pid, root] = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { for (const p of [pid, run.pid]) if (alive(p)) process.kill(p, 'SIGKILL'); });
  return { run, pid, root, closed, out: () => out };
}

test('a stray left by a run that finished is killed, named, and fails the run', async (t) => {
  const s = await start(t, { hang: false });
  assert.equal(await s.closed, 1, s.out());
  assert.ok(s.out().includes(`pid ${s.pid}:`), s.out());
  assert.equal(alive(s.pid), false);
});

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`a run cut off by ${signal} leaves no stray and no temp folder`, async (t) => {
    const s = await start(t, { hang: true });
    assert.ok(alive(s.pid));
    s.run.kill(signal);
    await until(() => !alive(s.pid) && !fs.existsSync(s.root));
    await s.closed;
  });
}

test('only a process of the run is found: a path as an argument or as the working directory is not enough', async (t) => {
  const { processesOf } = loadTs('src/main/suiteOrphans.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strays-'));
  t.after(() => rmTree(dir));
  const idle = ['-e', 'setInterval(() => {}, 1000); console.log(1)'];
  const kids = [
    spawn(process.execPath, [...idle, dir], { cwd: dir, env: { PWD: dir, OLDPWD: dir } }),
    spawn(process.execPath, idle, { env: { ANY: path.join(dir, 'x') } }),
    spawn(process.execPath, idle, { env: { ANY: dir + '-other/x' } })
  ];
  t.after(() => { for (const k of kids) k.kill('SIGKILL'); });
  await Promise.all(kids.map((k) => new Promise((r) => k.stdout.once('data', r))));
  assert.deepEqual(processesOf([dir]).map((o) => o.pid), [kids[1].pid]);
});
