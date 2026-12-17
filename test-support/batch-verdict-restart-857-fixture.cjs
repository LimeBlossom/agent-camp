'use strict';

// Shared fixture for test/batch-verdict-restart-857.test.cjs and its -b/-c parts.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');

require('./fixture-identity.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const soft = (file) => { try { return loadTs(file); } catch (error) { return { loadError: error }; } };

const resumeModule = soft('src/main/restartResume.ts');

const closeModule = soft('src/main/closeDrain.ts');

const quitModule = soft('src/main/campQuit.ts');

const watchdogModule = loadTs('src/main/quitWatchdog.ts');

const { CampRestartController } = loadTs('src/main/campRestart.ts');

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits for the queue itself to drain, not a timer; the test runner timeout is the backstop.
const settle = (hive) => hive.campSuiteQueue;
// Every gate sleeps this long when slowGateMs is set: longer than the old 2500ms settle tick; the old 3000ms until fails on the gates that run in sequence, so a wall-clock wait fails deterministically.
const SLOW_GATE_MS = 2600;

// Waits on the condition itself with no deadline: the test runner's own timeout bounds a hang, so load can't turn a slow wait into a wrong assertion.
const untilTrue = async (cond) => { while (!cond()) await tick(10); };

// No deadline either: the runner's timeout bounds a hang, so load cannot turn a slow wait into a silent false.
const until = async (cond) => { await untilTrue(cond); return true; };

// A repo with master (w/a, w/b, w/c, w/d branches) and dev (x/1, x/2), and a hive home. newHive() is one Camp process:
// calling it again after a hold is the restart (the same files, a fresh in-memory state).
function floor(t, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-batch-restart-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [] }));
  const repo = path.join(home, 'camp');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  const commit = (name) => { fs.writeFileSync(path.join(repo, name), name + '\n'); git(repo, 'add', name); git(repo, 'commit', '-qm', name); };
  commit('base.txt');
  git(repo, 'branch', 'dev');
  for (const branch of ['w/a', 'w/b', 'w/c', 'w/d']) { git(repo, 'checkout', '-q', '-b', branch, 'master'); commit(branch.replace('/', '-') + '.txt'); }
  for (const branch of ['x/1', 'x/2']) { git(repo, 'checkout', '-q', '-b', branch, 'dev'); commit(branch.replace('/', '-') + '.txt'); }
  git(repo, 'checkout', '-q', 'master');
  const tipName = {};
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d', 'x/1', 'x/2']) tipName[git(repo, 'rev-parse', b)] = b;
  const file = path.join(home, 'hive', 'batch-verdicts.json');
  t.after(() => { for (const h of f.hives) for (const release of Object.values(h.unblock)) release(); });
  const f = { home, repo, file, git: (...a) => git(repo, ...a), tip: (b) => git(repo, 'rev-parse', b), hives: [] };
  f.saved = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, verdicts: [], declined: [] });
  // opts: red = files whose group is red, named = whether the red names failing tests, unmerged = branches that never land,
  // holdAfter = a branch whose job result holds the lane (the drain), block = a branch whose gate waits for f.unblock[branch]().
  f.newHive = (over = {}) => {
    const o = { red: [], named: true, unmerged: [], holdAfter: null, block: [], ...opts, ...over };
    if (f.hives.length) o.holdAfter = over.holdAfter ?? null;
    const hive = new HiveManager(() => home);
    hive.setFfMergeDeps({ repos: { Camp: repo, GT: home } });
    hive.logs = [];
    const log = hive.appendLog.bind(hive);
    hive.appendLog = (e) => { hive.logs.push(e); return log(e); };
    hive.gates = [];
    hive.started = [];
    hive.results = {};
    hive.unblock = {};
    hive.settled = {};
    // Event-driven wait for a branch's done callback (no wall-clock deadline; the test runner's timeout is the backstop).
    const settledWaiters = {};
    hive.whenSettled = (branch) => (hive.settled[branch] ? Promise.resolve() : new Promise((resolve) => { (settledWaiters[branch] ||= []).push(resolve); }));
    hive.campSuiteRunner = async (plan) => {
      const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n').filter((n) => n !== 'base.txt').sort();
      const name = tipName[plan.candidate];
      hive.gates.push(files);
      if (name) hive.started.push(name);
      hive.marker = hive.batchGateRun;
      if (o.slowGateMs) await tick(o.slowGateMs);
      if (o.onGate) o.onGate(hive, plan, files);
      if (name && o.block.includes(name)) await new Promise((resolve) => { hive.unblock[name] = resolve; });
      if (o.throwOn && files.includes(o.throwOn)) throw new Error('gate crashed');
      const red = o.red.find((r) => files.includes(r));
      if (red) return o.named ? { ok: false, reason: 'Camp suite found regressions:\n- EditMode: Broken.By.' + red, failing: ['EditMode: Broken.By.' + red] } : { ok: false, reason: 'gate timed out', failing: [] };
      return { ok: true, line: 'camp green' };
    };
    hive.queue = (branch, target = 'master') => {
      const plan = { repo, target, branch, worktree: '.', base: git(repo, 'rev-parse', target), candidate: git(repo, 'rev-parse', branch) };
      hive.queueCampSuite(plan, () => true, (evidence) => {
        hive.results[branch] = evidence;
        if (evidence.result?.ok && !o.unmerged.includes(branch)) git(repo, 'update-ref', 'refs/heads/' + target, evidence.candidate);
        if (o.holdAfter === branch) hive.holdGateDrain('restart');
        hive.settled[branch] = true;
        for (const resolve of settledWaiters[branch] || []) resolve();
      });
    };
    f.hives.push(hive);
    return hive;
  };
  return f;
}

const used = (hive) => hive.logs.filter((e) => e.kind === 'camp-batch-verdict-used');

const skipped = (hive) => hive.logs.filter((e) => e.kind === 'camp-batch-gate-skip-declined');

// Card 877: a decline is keyed by tip alone, so a known-red tip stays out of batches after main moves.
const declineThenMoveMain = async (t) => {
  const f = floor(t, { holdAfter: 'w/a', unmerged: ['w/a'], red: ['w-b.txt'] });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.settled['w/a']);
  assert.equal(one.settled['w/a'], true);
  assert.ok(f.saved().declined.length >= 1, 'w/b was declined and saved');
  f.git('checkout', '-q', 'master');
  fs.writeFileSync(path.join(f.repo, 'later.txt'), 'later\n');
  f.git('add', 'later.txt');
  f.git('commit', '-qm', 'later');
  return f;
};

const { DRAIN_CAP_MS, DRAIN_GATE_CAP_MS, DRAIN_POLL_MS, drainVerdict, RestartResumer } = resumeModule;

// ── the hold on the lane while Camp drains ───────────────────────────────────────────────────────────────────────

// G1 (w/a on master) is mid-gate; B (w/b on master) is queued behind it in the same lane.
function heldFloor(t) {
  // B is on G1's target, so the second Camp slot does not take it (card 3459); it arrives once G1's gate runs, so no batch
  // covers it, and G1 never lands, so B's tip stays its own.
  const f = floor(t, { block: ['w/a'], unmerged: ['w/a'], onGate: (h, _plan, files) => { if (files.includes('w-a.txt') && !h.queuedB) { h.queuedB = true; h.queue('w/b'); } } });
  const hive = f.newHive();
  // laneHeld(): a lane link found the drain hold set and parked on it, so a test can wait for that instead of sleeping.
  let holdWait = hive.gateDrainWait;
  let holdSeen = false;
  Object.defineProperty(hive, 'gateDrainWait', { configurable: true, get() { if (holdWait) holdSeen = true; return holdWait; }, set(v) { holdWait = v; } });
  const laneHeld = () => holdSeen;
  hive.queue('w/a');
  const g1Done = until(() => hive.settled['w/a']);
  const started = () => until(() => hive.unblock['w/a']);
  const finishG1 = async () => { await started(); hive.unblock['w/a'](); await g1Done; };
  return { f, hive, finishG1, started, laneHeld };
}

// The wiring of the restart controller around the real hive, as mainPool builds it.
function controllerFixture(t, hive, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-restart-857-'));
  t.after(() => rmTree(root));
  const OLD = 'a'.repeat(40);
  const NEW = 'b'.repeat(40);
  const installDir = path.join(root, '.local/share/pokecamp');
  const builds = path.join(installDir, 'builds');
  fs.mkdirSync(builds, { recursive: true });
  for (const sha of [OLD, NEW]) fs.writeFileSync(path.join(builds, 'PokeCamp-' + sha + '.AppImage'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.symlinkSync(path.join(builds, 'PokeCamp-' + NEW + '.AppImage'), path.join(installDir, 'current.AppImage'));
  const calls = [];
  const quittingCalls = [];
  const options = {
    platform: 'linux', packaged: true, appImage: path.join(builds, 'PokeCamp-' + OLD + '.AppImage'), installDir, oldSha: OLD, args: [],
    getBlockers: () => [],
    startWatchdog: () => ({ arm() {}, cancel() {} }),
    holdGate: () => hive.holdGateDrain('restart'),
    releaseGate: () => hive.releaseGateDrain('restart'),
    setQuitting: (v) => { quittingCalls.push(v); hive.quitting = v; },
    teardownAndQuit: () => calls.push({ quit: true, holds: [...hive.gateDrainHolds], started: [...hive.started] }),
    writeResumeRecord: () => {},
    ...over
  };
  return { controller: new CampRestartController(options), calls, quittingCalls };
}

// ── closing the window ───────────────────────────────────────────────────────────────────────────────────────────

const { createCloseDrain } = closeModule;

function closeFixture(t, hive, over = {}) {
  const quits = [];
  let quitting = false;
  const drainCalls = [];
  const deps = {
    hive,
    drain: async (requestedAtMs, isCancelled) => { drainCalls.push(requestedAtMs); await until(() => isCancelled() || !hive.batchGateRun, 5000); return isCancelled() ? { ready: false, capped: false, holding: [], cut: [], cancelled: true } : { ready: true, capped: false, holding: [], cut: [] }; },
    quit: (via) => quits.push({ via, holds: [...hive.gateDrainHolds], started: [...hive.started] }),
    setQuitting: (v) => { quitting = v; hive.quitting = v; },
    ...over
  };
  return { close: createCloseDrain(deps), quits, drainCalls, isQuitting: () => quitting };
}

// Card 857 send-back 2, on Lime's drainForExternalRestart (d67359aaf): tools/camp-restart holds the lane as 'external'.
const extModule = loadTs('src/main/campExternalRestart.ts');

function externalDrain(hive, over = {}) {
  const quits = [];
  const logs = [];
  const flags = { quitting: true };
  const run = () => extModule.drainForExternalRestart({
    token: 'tok', capMs: resumeModule.DRAIN_GATE_CAP_MS,
    hold: () => hive.holdGateDrain('external'),
    release: () => { hive.releaseGateDrain('external'); flags.quitting = false; },
    drain: async () => { await until(() => !hive.batchGateRun, 5000); return { capped: false }; },
    log: (row) => logs.push(row),
    quit: () => quits.push({ holds: [...hive.gateDrainHolds], started: [...hive.started] }),
    ...over
  });
  return { run, quits, logs, flags };
}

// The production quitForExternalRestart (mainStall.ts) is createQuitForExternalRestart bound to these flags.
function externalQuit(hive, over = {}) {
  const flags = { allowQuit: false, externalRestartQuitting: false };
  const logs = [];
  const errors = [];
  const exits = [];
  const timers = new Set();
  const watchdog = watchdogModule.createQuitWatchdog({
    exit: (code) => exits.push(code),
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimer: (timer) => timers.delete(timer)
  });
  const campQuit = quitModule.createCampQuit({ log: (row) => logs.push(row), teardown: () => { throw new Error('teardown failed'); } });
  const teardownAndQuit = watchdogModule.createTeardownAndQuit({ setQuitting: (q) => { hive.quitting = q; }, watchdog, quit: (via) => campQuit(via) });
  const quitFor = extModule.createQuitForExternalRestart({
    capMs: resumeModule.DRAIN_GATE_CAP_MS,
    quitting: () => flags.externalRestartQuitting || flags.allowQuit,
    setExternalRestartQuitting: (v) => { flags.externalRestartQuitting = v; },
    setAllowQuit: (v) => { flags.allowQuit = v; },
    setHiveQuitting: (v) => { hive.quitting = v; },
    watchdog,
    cancelShutdown: () => {},
    holdLane: () => hive.holdGateDrain('external'),
    releaseLane: () => hive.releaseGateDrain('external'),
    drain: async () => { await until(() => !hive.batchGateRun, 5000); return { capped: false }; },
    log: (row) => logs.push(row),
    // The real teardownAndQuit factory: sets hive.quitting, arms the watchdog, then campQuit's teardown throws.
    parkAndQuit: () => teardownAndQuit('external-restart'),
    onError: (error) => errors.push(String(error)),
    ...over
  });
  return { quitFor, flags, logs, errors, exits, timers, watchdog, teardownAndQuit };
}

module.exports = { HiveManager, soft, resumeModule, closeModule, quitModule, watchdogModule, CampRestartController, git, tick, SLOW_GATE_MS, settle, until, untilTrue, floor, used, skipped, declineThenMoveMain, DRAIN_CAP_MS, DRAIN_GATE_CAP_MS, DRAIN_POLL_MS, drainVerdict, RestartResumer, heldFloor, controllerFixture, createCloseDrain, closeFixture, extModule, externalDrain, externalQuit };
