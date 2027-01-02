'use strict';
// Stays real-process because it runs the real python display helper and real process groups to prove the helper reaps an overdue run, which a fake child cannot show (the scripted twin is unity-broker-io-seam).

// Card task-20261208230930-2481: a Unity run outlives any Camp exit (card 2417 dropped --die-with-parent so a
// restart can adopt it). If no Camp comes back, the display helper is the reaper: a "WATCH <pgid> <reapAtMs>
// <killGraceSec>" line tells it when the run is overdue. Once the harness has let go (stdin closed), the helper
// ends the run's process group at reapAtMs (SIGTERM, then SIGKILL after the grace) and then stops its display.
// Before reapAtMs an adopted run is left alone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { spawnHeldShell } = require('../test-support/held-child.cjs');

const { UNITY_DISPLAY_HELPER } = loadTs('src/main/unityDisplayHelper.ts');
const hasPython = spawnSync('python3', ['-c', 'pass']).status === 0;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms) => { for (let i = 0; i < ms / 50 && !fn(); i++) await sleep(50); return fn(); };

/** The helper with a stand-in Xvfb that reports display 7 on its -displayfd and then idles. */
function startHelper(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-display-reap-'));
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

/** A stand-in run in its own process group (a leader plus a child, like bwrap and Unity). */
function fakeRun(t, { ignoreTerm = false } = {}) {
  const trap = ignoreTerm ? "trap '' TERM; " : '';
  const run = spawnHeldShell([], { before: `${trap}trap 'kill -9 0' EXIT; sleep 300 & `, detached: true });
  run.unref();
  t.after(() => { try { process.kill(-run.pid, 'SIGKILL'); } catch { /* gone */ } });
  return run.pid;
}

test('a run whose Camp is gone is ended at its reap time, and its display with it', { skip: !hasPython }, async (t) => {
  const h = startHelper(t);
  const serverPid = await h.ready;
  const run = fakeRun(t);
  const reapAtMs = Date.now() + 1500;
  h.child.stdin.write(`WATCH ${run} ${reapAtMs} 1\n`);
  h.child.stdin.end();
  await sleep(700);
  assert.equal(groupAlive(run), true, 'before its reap time the run is left alone');
  assert.equal(alive(serverPid), true, 'and keeps its display');
  assert.equal(await waitFor(() => !groupAlive(run), 5000), true, 'the run group was ended at its reap time');
  assert.ok(Date.now() >= reapAtMs, 'not before the reap time');
  assert.equal(await waitFor(h.exited, 5000), true, 'the helper exited');
  assert.equal(await waitFor(() => !alive(serverPid), 2000), true, 'the X server stopped');
});

test('a run that ignores SIGTERM is killed after the grace', { skip: !hasPython }, async (t) => {
  const h = startHelper(t);
  const serverPid = await h.ready;
  const run = fakeRun(t, { ignoreTerm: true });
  await sleep(200); // let the trap install before the helper signals
  h.child.stdin.write(`WATCH ${run} ${Date.now() + 300} 1\n`);
  h.child.stdin.end();
  assert.equal(await waitFor(() => !groupAlive(run), 6000), true, 'SIGKILL followed the grace');
  assert.equal(await waitFor(h.exited, 5000), true);
  assert.equal(await waitFor(() => !alive(serverPid), 2000), true);
});

test('an adopted run within its timeout is left alone, display included', { skip: !hasPython }, async (t) => {
  const h = startHelper(t);
  const serverPid = await h.ready;
  const run = fakeRun(t);
  h.child.stdin.write(`WATCH ${run} ${Date.now() + 60_000} 1\n`);
  h.child.stdin.end();
  await sleep(2500);
  assert.equal(groupAlive(run), true, 'the run still lives');
  assert.equal(h.exited(), false, 'the helper still holds the display');
  assert.equal(alive(serverPid), true, 'the X server is up');
  process.kill(-run, 'SIGKILL');
  assert.equal(await waitFor(h.exited, 5000), true, 'it lets go once the run ends on its own');
  assert.equal(await waitFor(() => !alive(serverPid), 2000), true);
});

test('while the harness still holds the helper, the reap time is not the helper\'s call', { skip: !hasPython }, async (t) => {
  const h = startHelper(t);
  const serverPid = await h.ready;
  const run = fakeRun(t);
  h.child.stdin.write(`WATCH ${run} ${Date.now() + 300} 1\n`);
  await sleep(1500);
  assert.equal(groupAlive(run), true, 'a live Camp times its own runs out');
  assert.equal(alive(serverPid), true);
  h.child.stdin.end();
  assert.equal(await waitFor(() => !groupAlive(run), 5000), true, 'once it lets go, the overdue run is reaped');
  assert.equal(await waitFor(h.exited, 5000), true);
});
