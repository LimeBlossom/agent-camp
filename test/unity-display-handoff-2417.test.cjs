'use strict';
// Stays real-process because it runs the real python display helper and a real process group to prove the handoff survives a harness exit (the scripted twin is unity-broker-io-seam).

// Card task-20261208164242-2417 (restart stage 1a), step 3: a Unity run keeps its private display across a
// Camp restart. The display helper stops its X server when the harness lets go (stdin closes), unless a
// "WATCH <pgid>" line named the run's process group and that group still lives: then it waits for the run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { UNITY_DISPLAY_HELPER } = loadTs('src/main/unityDisplayHelper.ts');
const hasPython = spawnSync('python3', ['-c', 'pass']).status === 0;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms) => { for (let i = 0; i < ms / 50 && !fn(); i++) await sleep(50); return fn(); };

/** The helper with a stand-in Xvfb that reports display 7 on its -displayfd and then idles. */
function startHelper(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-display-'));
  t.after(() => rmTree(dir));
  const helper = path.join(dir, 'unity-display.py');
  fs.writeFileSync(helper, UNITY_DISPLAY_HELPER);
  const server = path.join(dir, 'Xvfb');
  fs.writeFileSync(server, '#!/usr/bin/env node\nconst fd = Number(process.argv[process.argv.indexOf("-displayfd") + 1]);\nrequire("fs").writeSync(fd, "7\\n");\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  const child = spawn('python3', [helper, '1920', '1080', server], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  let exited = false;
  child.once('exit', () => { exited = true; });
  const ready = new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = /^DISPLAY 7 (\d+)$/m.exec(out);
      if (m) resolve(Number(m[1]));
      else if (/^ERROR/m.test(out)) reject(new Error(out));
    });
  });
  return { child, ready, exited: () => exited };
}

function fakeRun(t) {
  const run = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  run.unref();
  t.after(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch { /* gone */ } });
  return run.pid;
}

test('with no watched run, the display stops as soon as the harness lets go', { skip: !hasPython }, async (t) => {
  const h = startHelper(t);
  const serverPid = await h.ready;
  h.child.stdin.end();
  assert.equal(await waitFor(h.exited, 5000), true, 'the helper exited');
  assert.equal(await waitFor(() => !alive(serverPid), 2000), true, 'the X server stopped');
});

test('a watched run keeps its display after the harness lets go, until its process group ends', { skip: !hasPython }, async (t) => {
  const h = startHelper(t);
  const serverPid = await h.ready;
  const run = fakeRun(t);
  h.child.stdin.write(`WATCH ${run}\n`);
  h.child.stdin.end();
  await sleep(1500);
  assert.equal(h.exited(), false, 'the helper stays while the run lives');
  assert.equal(alive(serverPid), true, 'the X server stays up for the run');
  process.kill(-run, 'SIGKILL');
  assert.equal(await waitFor(h.exited, 5000), true, 'the helper exited once the run ended');
  assert.equal(await waitFor(() => !alive(serverPid), 2000), true, 'the X server stopped');
});

test('a watched run that already ended does not hold the display', { skip: !hasPython }, async (t) => {
  const h = startHelper(t);
  const serverPid = await h.ready;
  const run = fakeRun(t);
  process.kill(-run, 'SIGKILL');
  await waitFor(() => !alive(run), 2000);
  h.child.stdin.write(`WATCH ${run}\n`);
  h.child.stdin.end();
  assert.equal(await waitFor(h.exited, 5000), true);
  assert.equal(await waitFor(() => !alive(serverPid), 2000), true);
});
