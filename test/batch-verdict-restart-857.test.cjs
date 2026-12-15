'use strict';

// Card task-20261214052239-857: a Camp restart must not throw away merge-lane work. The batch verdicts and
// declined tips persist to <hive>/batch-verdicts.json, the restart drain waits for the in-flight batch gate and keeps
// the lane held until the quit, and every quit path logs camp-quit with its via. One test per frozen design row.
//
// Pinned API (this file is the spec for step 3):
//   HiveManager: batchGateRun {since, branch}|null (set around every camp batchedGateResult call, cleared in finally),
//     gateDrainHolds Set of 'restart'|'close' (the lane starts no job while it is non-empty), holdGateDrain(owner),
//     releaseGateDrain(owner) (kicks the lane), quitting boolean.
//   <hive>/batch-verdicts.json: {version:1, verdicts:[[repo\0tree, CampSuiteResult]], declined:[repo\0tip]} (base dropped, card 877).
//   restartResume.ts: DRAIN_GATE_CAP_MS (25 min), drainVerdict({..., gate}) and RestartResumerDeps.batchGate.
//   CampRestartController options: holdGate, releaseGate, setQuitting; teardownAndQuit('restart').
//   src/main/closeDrain.ts createCloseDrain({hive, drain, quit, setQuitting}) -> {confirm, dismiss}.
//   src/main/campQuit.ts QUIT_VIAS and createCampQuit({log, teardown}) -> (via) => void.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const soft = (file) => { try { return loadTs(file); } catch (error) { return { loadError: error }; } };
const resumeModule = soft('src/main/restartResume.ts');
const closeModule = soft('src/main/closeDrain.ts');
const quitModule = soft('src/main/campQuit.ts');
const { CampRestartController } = loadTs('src/main/campRestart.ts');

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = (hive) => Promise.race([hive.campSuiteQueue, tick(2500)]);
const until = async (cond, ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) return false; await tick(10); } return true; };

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
    hive.campSuiteRunner = async (plan) => {
      const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n').filter((n) => n !== 'base.txt').sort();
      const name = tipName[plan.candidate];
      hive.gates.push(files);
      if (name) hive.started.push(name);
      hive.marker = hive.batchGateRun;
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
      });
    };
    f.hives.push(hive);
    return hive;
  };
  return f;
}

const tipsOf = (f, ...names) => names.map((n) => f.tip(n));
const used = (hive) => hive.logs.filter((e) => e.kind === 'camp-batch-verdict-used');
const skipped = (hive) => hive.logs.filter((e) => e.kind === 'camp-batch-gate-skip-declined');
const batches = (hive) => hive.logs.filter((e) => e.kind === 'camp-batch-gate');

// ── batch-verdicts.json: what survives a restart ─────────────────────────────────────────────────────────────────

test('batch verdicts survive a restart and the next head job reports camp-batch-verdict-used', async (t) => {
  const f = floor(t, { holdAfter: 'w/a' });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.settled['w/a']);
  assert.equal(one.settled['w/a'], true, 'the head job finished');
  assert.deepEqual(one.gates.length, 1, 'one gate ran the whole batch');
  assert.equal(f.saved().verdicts.length, 2, 'the verdicts for w/b and w/c were saved to batch-verdicts.json');
  // Camp restarts here: a new process reads the file, the head job of the next batch takes the cached verdict.
  const two = f.newHive();
  two.queue('w/b');
  two.queue('w/c');
  await settle(two);
  assert.equal(two.gates.length, 0, 'no gate ran after the restart: ' + JSON.stringify(two.gates));
  assert.equal(used(two).length, 2, JSON.stringify(two.logs.map((e) => e.kind)));
  assert.equal(two.results['w/b'].result?.ok, true);
  assert.equal(two.results['w/c'].result?.ok, true);
});

test('a consumed batch verdict is not reloaded after a restart', async (t) => {
  const f = floor(t, { holdAfter: 'w/a' });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.settled['w/a']);
  assert.equal(f.saved().verdicts.length, 2);
  const two = f.newHive({ unmerged: ['w/b'] });
  two.queue('w/b');
  await until(() => two.settled['w/b']);
  assert.equal(used(two).length, 1, 'w/b took its cached verdict');
  assert.equal(f.saved().verdicts.length, 1, 'the consumed verdict was deleted from the file');
  const three = f.newHive();
  three.queue('w/b');
  await settle(three);
  assert.equal(used(three).length, 0, 'a consumed verdict is gone after another restart');
  // w/b's own green was saved when it took the verdict, so its replay reuses that green: check the reloaded map.
  three.loadBatchVerdicts();
  assert.equal(three.gtBatchVerdicts.size, 1, 'only the unconsumed verdict (w/c) is reloaded');
});

test('declined batch tips survive a restart and stay out of the next batch', async (t) => {
  const f = floor(t, { holdAfter: 'w/a', unmerged: ['w/a'], red: ['w-b.txt'] });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.settled['w/a']);
  assert.equal(one.settled['w/a'], true);
  const [tipB] = tipsOf(f, 'w/b');
  assert.ok(f.saved().declined.includes(f.repo + '\0' + tipB), JSON.stringify(f.saved().declined));
  // w/d heads the next batch: w/a's own green was saved by the first batch, so its replay would merge on that green
  // and never batch.
  const two = f.newHive();
  two.queue('w/d');
  two.queue('w/b');
  await settle(two);
  assert.equal(skipped(two).length, 1, JSON.stringify(two.logs.map((e) => e.kind)));
  assert.deepEqual(skipped(two)[0].branches, ['w/b']);
});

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

test('a tip declined on an older base stays out of the next batch after main moves', async (t) => {
  const f = await declineThenMoveMain(t);
  const two = f.newHive();
  two.queue('w/d');
  two.queue('w/b');
  await settle(two);
  assert.equal(skipped(two).length, 1, JSON.stringify(two.logs.map((e) => e.kind)));
  assert.deepEqual(skipped(two)[0].branches, ['w/b']);
  assert.deepEqual(two.gates[0], ['later.txt', 'w-d.txt'], 'w/d was gated without w/b: ' + JSON.stringify(two.gates));
});

test('a declined tip at the head of the queue is gated alone and its decline is dropped', async (t) => {
  const f = await declineThenMoveMain(t);
  const two = f.newHive();
  two.queue('w/b');
  two.queue('w/d');
  await settle(two);
  assert.ok(two.gates.length >= 1, 'w/b ran its own gate');
  assert.deepEqual(two.gates[0], ['later.txt', 'w-b.txt'], 'w/b ran alone: ' + JSON.stringify(two.gates));
  assert.equal(two.logs.filter((e) => e.kind === 'camp-batch-gate-declined-head-alone').length, 1);
  assert.ok(!f.saved().declined.some((k) => k.includes(f.tip('w/b'))), 'the decline was dropped once its own job judged it');
});

test('a decline saved with its base before card 877 still keeps the tip out of batches', async (t) => {
  const f = floor(t);
  fs.writeFileSync(f.file, JSON.stringify({ version: 1, verdicts: [], declined: [f.repo + '\0' + f.tip('w/b') + '\0' + 'f'.repeat(40)] }));
  const hive = f.newHive();
  hive.queue('w/d');
  hive.queue('w/b');
  await settle(hive);
  assert.deepEqual(skipped(hive).map((e) => e.branches), [['w/b']], JSON.stringify(hive.logs.map((e) => e.kind)));
});

test('a batch verdict from a gate killed at shutdown is not saved', async (t) => {
  // Control: the same batch saves its verdicts when Camp is not quitting.
  const control = floor(t, { unmerged: ['w/a'] });
  const alive = control.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) alive.queue(b);
  await settle(alive);
  assert.equal(control.saved().verdicts.length, 2, 'control: a live gate saves its verdicts');
  const f = floor(t, { unmerged: ['w/a'], red: ['w-b.txt'], onGate: (hive) => { hive.quitting = true; } });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.results['w/a'] && one.results['w/c'], 3000);
  assert.equal(one.quitting, true);
  assert.equal(one.gtBatchVerdicts.size, 0, 'nothing remembered from a gate killed at shutdown');
  assert.equal(one.batchDeclinedTips.size, 0, 'nothing declined from a gate killed at shutdown');
  assert.deepEqual(f.saved().verdicts, []);
  assert.deepEqual(f.saved().declined, []);
});

test('a red batch verdict with no named failing tests stays out of the file after a later green save and its tip stays out of the next batch', async (t) => {
  // Order: a (master, batch with b and c, b red without named tests), x/1 and x/2 on dev (a green batch that saves the
  // whole maps), then b and c. The lane is held after x/1, so the red verdict is still unconsumed in memory.
  const f = floor(t, { unmerged: ['w/a'], red: ['w-b.txt'], named: false, holdAfter: 'x/1' });
  const one = f.newHive();
  one.queue('w/a');
  one.queue('x/1', 'dev');
  one.queue('x/2', 'dev');
  one.queue('w/b');
  one.queue('w/c');
  await until(() => one.settled['x/1']);
  assert.equal(one.settled['x/1'], true, 'the green dev batch ran');
  const saved = f.saved();
  assert.ok(saved.verdicts.length >= 1, 'the green batch saved something: the control for the filter');
  for (const [, verdict] of saved.verdicts) assert.ok(verdict.ok || verdict.failing?.length, 'no unnamed red in the file: ' + JSON.stringify(verdict));
  assert.ok(saved.declined.includes(f.repo + '\0' + f.tip('w/b')), 'the unnamed red tip is saved as declined');
  const two = f.newHive();
  two.queue('w/d');
  two.queue('w/b');
  await settle(two);
  assert.deepEqual(skipped(two).map((e) => e.branches), [['w/b']], 'w/b stays out of the next batch: ' + JSON.stringify(two.logs.map((e) => e.kind)));
});

test('batch expectations are not persisted, so a restart leaves no stale expectation', async (t) => {
  const f = floor(t, { holdAfter: 'w/a' });
  const one = f.newHive();
  for (const b of ['w/a', 'w/b', 'w/c']) one.queue(b);
  await until(() => one.settled['w/a']);
  assert.ok(one.gtBatchExpect.size >= 1, 'the batch set expectations in memory');
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved).sort(), ['declined', 'verdicts', 'version']);
  // Main moves, so w/b's saved verdict no longer matches its tree: the miss must not blame a pre-restart batch.
  fs.writeFileSync(path.join(f.repo, 'later.txt'), 'later\n');
  f.git('add', 'later.txt');
  f.git('commit', '-qm', 'later');
  const two = f.newHive();
  two.queue('w/b');
  await settle(two);
  assert.equal(two.gtBatchExpect.size, 0);
  assert.equal(two.logs.filter((e) => e.kind === 'camp-batch-verdict-missed').length, 0);
});

test('an unreadable batch-verdicts file logs batch-verdicts-load-failed and starts empty', async (t) => {
  for (const content of ['{not json', JSON.stringify({ version: 2, verdicts: [], declined: [] })]) {
    const f = floor(t);
    fs.writeFileSync(f.file, content);
    const hive = f.newHive();
    for (const b of ['w/a', 'w/b']) hive.queue(b);
    await settle(hive);
    assert.equal(hive.logs.filter((e) => e.kind === 'batch-verdicts-load-failed').length, 1, content);
    assert.equal(hive.gates.length, 1, 'a fresh batch runs its own gate');
    assert.equal(hive.results['w/a'].result?.ok, true);
    assert.equal(f.saved().version, 1, 'the next save replaces the bad file');
  }
});

// ── the in-flight gate marker and the drain ──────────────────────────────────────────────────────────────────────

test('the in-flight batch gate marker clears when the gate throws', async (t) => {
  const f = floor(t, { throwOn: 'w-a.txt' });
  const hive = f.newHive();
  assert.equal(hive.batchGateRun, null);
  hive.queue('w/a');
  await settle(hive);
  assert.equal(hive.marker?.branch, 'w/a', 'the marker named the branch while its gate ran');
  assert.equal(typeof hive.marker?.since, 'number');
  assert.equal(hive.batchGateRun, null, 'cleared in finally');
});

const { DRAIN_CAP_MS, DRAIN_GATE_CAP_MS, DRAIN_POLL_MS, drainVerdict, RestartResumer } = resumeModule;
const NOW = Date.parse('2026-12-14T08:00:00.000Z');
function resumer(over = {}) {
  let now = NOW;
  const logs = [];
  const deps = {
    root: () => null, bossId: () => 'god', live: () => [], openCalls: () => [], unityAgents: () => [], batchGate: () => null,
    log: (e) => logs.push(e), now: () => now, sleep: async (ms) => { now += ms; }, ...over
  };
  return { r: new RestartResumer(deps), logs, nowOf: () => now };
}

test('restart drain waits for the in-flight batch gate', async () => {
  const gate = { since: NOW, branch: 'w/a' };
  const held = drainVerdict({ inToolCall: [], unityAgents: [], requestedAtMs: NOW, nowMs: NOW + DRAIN_CAP_MS, gate });
  assert.equal(held.ready, false, 'the 5 minute tool cap does not release a restart waiting on a gate');
  assert.equal(drainVerdict({ inToolCall: [], unityAgents: [], requestedAtMs: NOW, nowMs: NOW + 1000, gate: null }).ready, true);
  let polls = 0;
  const h = resumer({ batchGate: () => (++polls <= 3 ? gate : null) });
  const v = await h.r.drain(NOW);
  assert.equal(v.ready, true);
  const row = h.logs.find((e) => e.kind === 'restart-drain');
  assert.equal(row.gateWaitMs, 3 * DRAIN_POLL_MS);
  assert.equal(row.gateCapped, false);
});

test('restart drain stops waiting for the batch gate at its cap', async () => {
  assert.equal(DRAIN_GATE_CAP_MS, 25 * 60_000);
  const gate = { since: NOW, branch: 'w/a' };
  assert.equal(drainVerdict({ inToolCall: [], unityAgents: [], requestedAtMs: NOW, nowMs: NOW + DRAIN_GATE_CAP_MS - 1, gate }).ready, false);
  const h = resumer({ batchGate: () => gate });
  const v = await h.r.drain(NOW);
  assert.equal(v.ready, true);
  assert.equal(h.nowOf(), NOW + DRAIN_GATE_CAP_MS);
  const row = h.logs.find((e) => e.kind === 'restart-drain');
  assert.equal(row.gateCapped, true);
});

// ── the hold on the lane while Camp drains ───────────────────────────────────────────────────────────────────────

// G1 (w/a on master) is mid-gate; B (w/b on master) is queued behind it in the same lane.
function heldFloor(t) {
  // B is on G1's target, so the second Camp slot does not take it (card 3459); it arrives once G1's gate runs, so no batch
  // covers it, and G1 never lands, so B's tip stays its own.
  const f = floor(t, { block: ['w/a'], unmerged: ['w/a'], onGate: (h, _plan, files) => { if (files.includes('w-a.txt') && !h.queuedB) { h.queuedB = true; h.queue('w/b'); } } });
  const hive = f.newHive();
  hive.queue('w/a');
  const g1Done = until(() => hive.settled['w/a']);
  const started = () => until(() => hive.unblock['w/a']);
  const finishG1 = async () => { await started(); hive.unblock['w/a'](); await g1Done; };
  return { f, hive, finishG1, started };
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

test('the merge lane starts no new gate while a restart drains', async (t) => {
  const { hive, finishG1 } = heldFloor(t);
  const { controller } = controllerFixture(t, hive, { drain: () => new Promise(() => {}) });
  controller.request({});
  await tick();
  assert.deepEqual([...hive.gateDrainHolds], ['restart'], 'the hold is set before the drain is awaited');
  await finishG1();
  await tick(100);
  assert.deepEqual(hive.started, ['w/a'], 'B did not start while the restart drains');
});

test('the gate drain hold stays set from drain ready until quit so no new gate starts', async (t) => {
  const { hive, finishG1 } = heldFloor(t);
  let ready;
  const drain = async () => { await new Promise((resolve) => { ready = resolve; }); await tick(100); return { ready: true, capped: false, holding: [], cut: [] }; };
  const { controller, calls } = controllerFixture(t, hive, { drain });
  const done = controller.request({});
  await tick();
  await finishG1();
  ready();
  assert.equal((await done).ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].holds, ['restart'], 'the hold was still set when teardownAndQuit ran');
  assert.deepEqual(calls[0].started, ['w/a'], 'no gate started for the queued card between drain ready and quit');
  assert.deepEqual([...hive.gateDrainHolds], ['restart'], 'it is never released on a successful quit');
});

test('the gate drain hold clears and the lane resumes when the restart is cancelled', async (t) => {
  const { hive, finishG1 } = heldFloor(t);
  let cancelRestart;
  let cancelled = () => false;
  const drain = async (_ms, isCancelled) => { cancelled = isCancelled; await until(isCancelled, 5000); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; };
  const { controller, calls } = controllerFixture(t, hive, {
    drain,
    beginShutdown: (complete, cancel) => { cancelRestart = cancel; complete(); return { ok: true }; }
  });
  assert.equal((await controller.request({})).ok, true);
  await tick();
  await finishG1();
  await tick(50);
  assert.deepEqual(hive.started, ['w/a'], 'held while the drain runs');
  cancelRestart();
  await tick(100);
  assert.equal(cancelled(), true);
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b'], 'the lane started the queued card once the restart was cancelled');
  assert.deepEqual(calls, []);
});

test('the gate drain hold clears and the lane resumes when the drain throws', async (t) => {
  const { hive, finishG1 } = heldFloor(t);
  const { controller, calls } = controllerFixture(t, hive, { drain: async () => { await tick(50); throw new Error('drain broke'); } });
  const done = controller.request({});
  await tick();
  await finishG1();
  const result = await done;
  assert.equal(result.ok, false);
  await tick(100);
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b']);
  assert.deepEqual(calls, [], 'no quit ran');
});

test('the gate drain hold clears and the lane resumes when the quit fails', async (t) => {
  const { hive, finishG1 } = heldFloor(t);
  const drain = async () => { await tick(30); return { ready: true, capped: false, holding: [], cut: [] }; };
  const { controller, quittingCalls } = controllerFixture(t, hive, { drain, teardownAndQuit: () => { throw new Error('quit failed'); } });
  const done = controller.request({});
  await tick();
  await finishG1();
  const result = await done;
  assert.equal(result.ok, false);
  await tick(100);
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.equal(hive.quitting, false, 'the quitting flag the restart set is cleared again: ' + JSON.stringify(quittingCalls));
  assert.deepEqual(hive.started, ['w/a', 'w/b']);
});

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

test('closing Camp mid-gate holds the lane from drain ready until quit', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  assert.ok(hive.batchGateRun, 'G1 is in flight');
  const { close, quits } = closeFixture(t, hive, { drain: async () => { await until(() => !hive.batchGateRun, 5000); await tick(100); return { ready: true, capped: false, holding: [], cut: [] }; } });
  const confirmed = close.confirm();
  await tick();
  assert.deepEqual([...hive.gateDrainHolds], ['close']);
  await finishG1();
  await confirmed;
  assert.equal(quits.length, 1);
  assert.equal(quits[0].via, 'close');
  assert.deepEqual(quits[0].holds, ['close'], 'the close hold was still set at quit');
  assert.deepEqual(quits[0].started, ['w/a'], 'no gate started for the queued card between drain ready and quit');
});

test('dismissing the close drain releases the lane', async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  const { close, quits } = closeFixture(t, hive, { drain: async (_ms, isCancelled) => { await until(isCancelled, 5000); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; } });
  const confirmed = close.confirm();
  await tick();
  await finishG1();
  await tick(50);
  assert.deepEqual(hive.started, ['w/a'], 'held while the close drain waits');
  close.dismiss();
  await confirmed;
  await tick(100);
  assert.deepEqual([...hive.gateDrainHolds], []);
  assert.deepEqual(hive.started, ['w/a', 'w/b']);
  assert.deepEqual(quits, []);
});

test('a failed close drain releases the lane', async (t) => {
  for (const failing of ['drain', 'quit']) {
    const { hive, finishG1, started } = heldFloor(t);
    await started();
    const over = failing === 'drain'
      ? { drain: async () => { await tick(30); throw new Error('drain broke'); } }
      : { drain: async () => { await tick(30); return { ready: true, capped: false, holding: [], cut: [] }; }, quit: () => { throw new Error('quit failed'); } };
    const { close, isQuitting } = closeFixture(t, hive, over);
    const confirmed = close.confirm().catch(() => 'rejected');
    await tick();
    await finishG1();
    await confirmed;
    await tick(100);
    assert.deepEqual([...hive.gateDrainHolds], [], failing);
    assert.equal(isQuitting(), false, failing + ': quitting cleared');
    assert.deepEqual(hive.started, ['w/a', 'w/b'], failing);
  }
});

test("releasing the close hold keeps a restart's hold on the lane", async (t) => {
  const { hive, finishG1, started } = heldFloor(t);
  await started();
  const { close } = closeFixture(t, hive, { drain: async (_ms, isCancelled) => { await until(isCancelled, 5000); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; } });
  const confirmed = close.confirm();
  await tick();
  hive.holdGateDrain('restart');
  await finishG1();
  close.dismiss();
  await confirmed;
  await tick(100);
  assert.deepEqual([...hive.gateDrainHolds], ['restart']);
  assert.deepEqual(hive.started, ['w/a'], 'the restart still holds the lane');
});

test('a second close quits now even during a restart drain', async (t) => {
  // A second confirm while the close drain waits.
  const first = heldFloor(t);
  await first.started();
  const a = closeFixture(t, first.hive, { drain: async (_ms, isCancelled) => { await until(isCancelled, 5000); return { ready: false, capped: false, holding: [], cut: [], cancelled: true }; } });
  const waiting = a.close.confirm();
  await tick();
  assert.equal(a.quits.length, 0);
  await a.close.confirm();
  assert.deepEqual(a.quits.map((q) => q.via), ['close-now']);
  a.close.dismiss();
  await waiting;
  // A confirm while a restart drain holds the lane.
  const second = heldFloor(t);
  await second.started();
  second.hive.holdGateDrain('restart');
  const b = closeFixture(t, second.hive, { drain: async () => { throw new Error('a restart drain is running: do not start another'); } });
  await b.close.confirm();
  assert.deepEqual(b.quits.map((q) => q.via), ['close-now']);
  assert.deepEqual(b.quits[0].holds, ['restart'], "the restart's hold is left alone: the process exits");
});

// ── camp-quit log ────────────────────────────────────────────────────────────────────────────────────────────────

test('every quit path logs camp-quit with its via', () => {
  const { QUIT_VIAS, createCampQuit } = quitModule;
  assert.deepEqual([...QUIT_VIAS].sort(), ['close', 'close-now', 'external-restart', 'restart', 'signal', 'window-all-closed']);
  const events = [];
  const order = [];
  const quit = createCampQuit({ log: (e) => { events.push(e); order.push('log'); }, teardown: () => order.push('teardown') });
  for (const via of QUIT_VIAS) quit(via);
  assert.deepEqual(events.map((e) => [e.kind, e.via]), [...QUIT_VIAS].map((via) => ['camp-quit', via]));
  assert.deepEqual(order.slice(0, 2), ['log', 'teardown'], 'the line is written before the teardown starts');
  // Every call site of the real teardownAndQuit names its via.
  const dir = path.join(__dirname, '..', 'src', 'main');
  const seen = new Set();
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const lines = fs.readFileSync(path.join(dir, name), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/function teardownAndQuit|^import /.test(line)) return;
      for (const m of line.matchAll(/teardownAndQuit\(([^)]*)\)/g)) {
        const via = m[1].replace(/['"]/g, '');
        assert.ok(QUIT_VIAS.includes(via), name + ':' + (i + 1) + ' calls teardownAndQuit(' + m[1] + ') without a known via');
        seen.add(via);
      }
    });
  }
  for (const via of ['window-all-closed', 'signal', 'external-restart', 'restart']) assert.ok(seen.has(via), 'a call site passes via ' + via);
});
