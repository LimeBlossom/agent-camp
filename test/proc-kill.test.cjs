'use strict';
/**
 * procKill tests - prove the PID-release hardening works on a REAL process
 * tree. Self-contained, no framework - run with `node test/proc-kill.test.cjs`
 * (mirrors test/breaker.test.cjs). POSIX-only assertions (the Windows path is
 * `taskkill /T /F`, exercised in CI on a Windows runner if ever added); on
 * win32 this file exits 0 after a smoke import.
 *
 * Scenario mirroring the leak: a session leader that IGNORES SIGHUP (like a
 * wedged TUI) with a live child of its own. A bare pty kill() leaves both
 * running forever; ensureKilled() must reap the whole group.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { spawn, execFileSync } = require('node:child_process');

const SRC = path.join(__dirname, '..', 'src', 'main', 'procKill.ts');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'prockill-'));
const js = ts.transpileModule(fs.readFileSync(SRC, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;
fs.writeFileSync(path.join(out, 'procKill.js'), js, 'utf8');
const { isAlive, hardKillTree, ensureKilled, groupMembers, shouldSweep, reapTreesNow } = require(path.join(out, 'procKill.js'));

if (process.platform === 'win32') {
  console.log('  ok  (win32: smoke import only - POSIX group semantics not applicable)');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Upper bound for a kill to take effect; polled, so a fast machine returns early. */
const SETTLE_MS = 10_000;
const POLL_MS = 20;
/** Upper bound for a leader to print READY. Exceeding it fails the spawn loudly. */
const SPAWN_READY_MS = 5_000;
/** The default leader: traps HUP, forks a child, then prints READY. */
const STUBBORN_LEADER = 'trap "" HUP; sleep 60 & echo READY; wait';

/** Poll `pred` until it is true or SETTLE_MS elapses. Kills are async: reaping
 *  and group teardown can lag a fixed sleep under load, so assert after this. */
async function settle(pred) {
  const deadline = Date.now() + SETTLE_MS;
  while (!pred() && Date.now() < deadline) await sleep(POLL_MS);
}

/** groupMembers() returns null when its `ps` call times out under load. That is
 *  a transient read, not a verdict, so retry until ps answers. */
async function membersOf(pgid) {
  let members = null;
  await settle(() => (members = groupMembers(pgid)) !== null);
  return members;
}

/** Live pids in process group `pgid` (empty when the group is gone). */
function groupPids(pgid) {
  try {
    return execFileSync('pgrep', ['-g', String(pgid)], { encoding: 'utf8' })
      .split('\n').map((s) => s.trim()).filter(Boolean).map(Number);
  } catch { return []; } // pgrep exits 1 when no match
}

/** Pids spawned by the test body currently running (see runTree). */
let scope = null;

/**
 * Run one test body inside its own spawn scope. However the body ends - pass,
 * a failed assert, or a throw - every tree it spawned is hard-killed here, so a
 * failure can never leak a process group into the next test or the machine.
 */
async function runTree(body) {
  const outer = scope;
  const mine = (scope = []);
  try {
    await body();
  } finally {
    scope = outer;
    for (const pid of mine.splice(0)) hardKillTree(pid);
  }
}

/** Kill a tree the body is done with and stop tracking it. */
function reap(pid) {
  hardKillTree(pid);
  const i = scope ? scope.indexOf(pid) : -1;
  if (i >= 0) scope.splice(i, 1);
}

/**
 * Spawn a detached (own-process-group) leader running `script`. Resolves with
 * the pid once the leader prints READY (the default script does so after
 * `trap "" HUP` is installed and its child is forked). Rejects - fast, and
 * after killing the group - when the leader exits before READY, or when READY
 * does not arrive within SPAWN_READY_MS.
 *
 * It watches the leader's 'exit' event, not stdout 'close': a backgrounded
 * child inherits the stdout pipe, so 'close' does not fire until that child
 * dies, which made a pre-READY leader death hang for the child's full lifetime.
 */
function spawnTree(script = STUBBORN_LEADER, readyMs = SPAWN_READY_MS) {
  return new Promise((resolve, reject) => {
    const proc = spawn('sh', ['-c', script],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    proc.unref();
    scope?.push(proc.pid);
    let done = false;
    const timer = setTimeout(
      () => finish(new Error(`no READY from leader within ${readyMs} ms`)), readyMs);
    function finish(err) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        hardKillTree(proc.pid); // the group may still hold the child that kept the pipe open
        reject(err);
      } else {
        proc.stdout.destroy();
        resolve(proc.pid);
      }
    }
    proc.once('error', (e) => finish(e));
    proc.once('exit', (code, signal) =>
      finish(new Error(`leader exited before READY (code ${code}, signal ${signal})`)));
    proc.stdout.once('data', () => finish(null));
  });
}

let failures = 0;
async function test(name, fn) {
  try { await runTree(fn); console.log(`  ok  ${name}`); }
  catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

(async () => {
  await test('isAlive: true for a live process, false after it dies', async () => {
    const pid = await spawnTree();
    assert.ok(isAlive(pid), 'leader should be alive');
    reap(pid);
    await settle(() => !isAlive(pid));
    assert.ok(!isAlive(pid), 'leader should be dead after hardKillTree');
  });

  await test('hardKillTree reaps the WHOLE group, not just the leader', async () => {
    const pid = await spawnTree();
    const before = groupPids(pid);
    assert.ok(before.length >= 2, `expected leader+child in group, saw: ${before.join(',')}`);
    reap(pid);
    await settle(() => groupPids(pid).length === 0);
    assert.deepEqual(groupPids(pid), [], 'group should be empty');
  });

  await test('SIGHUP alone does NOT kill the stubborn leader (the leak)', async () => {
    const pid = await spawnTree();
    try { process.kill(pid, 'SIGHUP'); } catch { /* noop */ }
    await sleep(300);
    assert.ok(isAlive(pid), 'a HUP-trapping leader survives a bare SIGHUP - this is the leaked-PID case');
  });

  await test('ensureKilled escalates after the grace and releases every PID', async () => {
    const pid = await spawnTree();
    try { process.kill(pid, 'SIGHUP'); } catch { /* noop */ } // the polite kill that gets ignored
    ensureKilled(pid, 400);
    await settle(() => !isAlive(pid) && groupPids(pid).length === 0);
    assert.ok(!isAlive(pid), 'leader must be gone after escalation');
    assert.deepEqual(groupPids(pid), [], 'no survivors in the group');
  });

  await test('reapTreesNow has every tree gone when it returns, even ones ignoring HUP and TERM', async () => {
    const polite = await spawnTree();
    const deaf = await spawnTree('trap "" HUP TERM; sleep 60 & echo READY; wait');
    for (const p of [polite, deaf]) { try { process.kill(p, 'SIGHUP'); } catch { /* noop */ } } // the pty close
    reapTreesNow([polite, deaf], 400);
    await settle(() => groupPids(polite).length === 0 && groupPids(deaf).length === 0);
    assert.deepEqual(groupPids(polite), [], 'TERM should end a tree that ignores only HUP');
    assert.deepEqual(groupPids(deaf), [], 'a tree deaf to TERM must be SIGKILLed before quit');
  });

  await test('reapTreesNow returns early once the groups are gone, and tolerates bad pids', async () => {
    const pid = await spawnTree();
    const t0 = Date.now();
    reapTreesNow([pid, -5, 0, 1.5], 5_000);
    assert.ok(Date.now() - t0 < 2_000, `waited ${Date.now() - t0} ms for a tree that exits on TERM`);
  });

  await test('ensureKilled tolerates bad pids', async () => {
    ensureKilled(undefined);
    ensureKilled(-5);
    ensureKilled(0);
    ensureKilled(1.5);
  });

  await test('shouldSweep: sweeps survivors, skips recycled or empty groups, sweeps blind on ps failure', async () => {
    const snap = (pairs) => new Map(pairs);
    assert.equal(shouldSweep(snap([[5, 'a']]), snap([[5, 'a']])), true, 'same member survives -> reap');
    assert.equal(shouldSweep(snap([[5, 'a'], [6, 'b']]), snap([[6, 'b']])), true, 'any original survivor -> reap');
    assert.equal(shouldSweep(snap([[5, 'a']]), snap()), false, 'group gone -> nothing to reap');
    assert.equal(shouldSweep(snap([[5, 'a']]), snap([[5, 'zzz']])), false, 'same pid, new start time -> recycled, skip');
    assert.equal(shouldSweep(snap([[5, 'a']]), snap([[7, 'c']])), false, 'all strangers -> recycled, skip');
    assert.equal(shouldSweep(null, snap([[5, 'a']])), true, 'ps failed at schedule -> pre-guard behavior');
    assert.equal(shouldSweep(snap([[5, 'a']]), null), true, 'ps failed at sweep -> pre-guard behavior');
  });

  await test('groupMembers sees a real group and its start times', async () => {
    const pid = await spawnTree();
    const members = await membersOf(pid);
    assert.ok(members !== null, 'ps must answer within SETTLE_MS');
    assert.ok(members.size >= 2, `expected leader+child, saw ${members.size}`);
    for (const started of members.values()) assert.ok(started.length > 0, 'every member carries a start time');
  });

  await test('spawn fails fast when the leader dies before READY (inherited pipe must not hang it)', async () => {
    // The backgrounded sleep holds the stdout pipe open after the leader is
    // killed, so the old 'close'-based wait would block for the sleep's 60 s.
    const t0 = Date.now();
    await assert.rejects(spawnTree('sleep 60 & kill -9 $$; echo READY'), /leader exited before READY/);
    const took = Date.now() - t0;
    assert.ok(took < SPAWN_READY_MS, `took ${took} ms; must fail on the leader's exit, not wait for the child`);
  });

  await test('spawn fails loudly, not forever, when READY never arrives', async () => {
    // A leader that stays alive without printing: the bounded timeout must fire.
    const t0 = Date.now();
    const readyMs = 500;
    await assert.rejects(spawnTree('sleep 60', readyMs), /no READY from leader/);
    const took = Date.now() - t0;
    assert.ok(took >= readyMs - 20 && took < readyMs * 4, `timeout fired after ${took} ms`);
  });

  await test('cleanup reaps the group even when the body throws (no leak on a failed assert)', async () => {
    let pid;
    await assert.rejects(runTree(async () => {
      pid = await spawnTree();
      throw new Error('simulated failed assert');
    }), /simulated failed assert/);
    await settle(() => groupPids(pid).length === 0);
    assert.deepEqual(groupPids(pid), [], 'the group must be reaped by runTree, not left behind');
  });

  await test('ensureKilled never group-kills a stranger group that inherited the pgid (T1007)', async () => {
    // Deterministic pid reuse cannot be forced, so prove the guard at its seam:
    // a snapshot of tree A (then fully killed) against the live membership of an
    // unrelated tree B must refuse the sweep.
    const a = await spawnTree();
    const before = await membersOf(a);
    reap(a);
    await settle(() => !isAlive(a));
    const b = await spawnTree();
    assert.equal(shouldSweep(before, await membersOf(b)), false, 'stranger group must be spared');
    // And the live path stays intact: with the guard active, a genuinely
    // surviving group is still reaped (covered by the escalation test above).
  });

  process.exit(failures ? 1 : 0);
})();
