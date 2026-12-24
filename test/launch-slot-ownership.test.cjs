'use strict';

// Card 580, 2026-12-23: three review rounds each found one more way for a starting session to end without giving its
// launch slot back, which held every later launch for 120 s. The slot belongs to the live session, so no exit path has
// to release it. These run the production spawn door, kill paths, exit handler and pacer wiring on real PTYs.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { liftFunctions, liftConstructorArg } = require('../test-support/index-chunks.cjs');

const { LaunchPacer } = loadTs('src/main/launchPacer.ts');
const { PtyManager } = loadTs('src/main/pty.ts');
const { reportSpawnOutcome, restoreDormancyAfterRefusedSpawn } = loadTs('src/main/spawnWiring.ts');

const POSIX = process.platform !== 'win32';
const HOLD_MS = 120_000;
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function slice(from, to) {
  const source = indexSource();
  const a = source.indexOf(from);
  assert.ok(a >= 0, from);
  const b = source.indexOf(to, a);
  assert.ok(b > a, to);
  return source.slice(a, b + to.length);
}
const run = (code, scope) => new Function(...Object.keys(scope),
  ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(scope));

/** One launch slot, the production wiring, a fake clock and `/bin/sh` sessions that end when they read a line. */
function rig(t) {
  const s = { now: 1_000_000, ticks: [], checkIns: new Map(), started: [], torn: [], logs: [] };
  const ptyManager = new PtyManager();
  const ptyToAgent = new Map();
  let onTorn = () => {};
  const teardownPty = (id) => { ptyToAgent.delete(id); s.torn.push(id); onTorn(id); };
  const hive = {
    root: () => '/hive', enabled: () => true, agentProvider: () => 'claude', appendLog: (r) => s.logs.push(r),
    registry: () => ({ godId: 'boss', agents: {} }), inbox: () => [], tasks: () => ({}), setDormancy: () => {},
    startedSessionOn: () => {}, recordAgentExit: () => false
  };
  const deps = liftConstructorArg('launchPacer', {
    Date: { now: () => s.now }, hive, join: path.join, ptyManager,
    statSync: (p) => { const at = s.checkIns.get(path.basename(path.dirname(p))); if (at === undefined) throw new Error('ENOENT'); return { mtimeMs: at }; },
    setTimeout: (fn) => { s.ticks.push(fn); }
  });
  const launchPacer = new LaunchPacer({ ...deps, slots: 1, holdMs: HOLD_MS });
  const bootResume = { noteExit: async () => {} };
  const spawnStallWatch = { spawnBegan: () => () => {}, spawnsInFlight: () => 1, spawnAccepted: () => {}, spawned: () => {}, exited: () => {} };
  const { spawnAgentCore } = liftFunctions(['spawnAgentCore', 'spawnAgentCoreRaw'], {
    explicitWakeDispatches: new Map(), externalRestartQuitting: false, SDK_AGENT_SPAWN_REFUSAL: 'sdk-agent-refusal', poolWakeError: () => null, hive, launchPacer, bootResume, spawnStallWatch,
    admitSpawn: () => ({ release: () => {} }), restartPending: { state: () => 'none' }, mailWakesAgent: () => false, openCards: () => [], tasksOf: () => [],
    spawns: { begin: () => {} }, heldStarts: new Map(), bossSpawnHoldFor: () => null, agentSdkWorker: { isActive: () => false },
    refusedGateResult: () => ({ ok: false, error: 'gate' }), isClaudeProvider: (p) => p === 'claude',
    spawnAgentProcess: async (opts) => {
      s.started.push(opts.id);
      if (opts.outcome === 'throw') throw new Error('boot resume failed');
      if (opts.outcome === 'refuse') return { ok: false, error: 'refused' };
      const res = ptyManager.spawn({ id: opts.id, cwd: process.cwd(), command: '/bin/sh', args: ['-c', 'read line'] });
      if (res.ok) ptyToAgent.set(opts.id, opts.hive.id);
      return res;
    },
    control: { sessionStarted: () => {} }, sessionWork: () => [], ptyForAgent: () => 'live', roster: { read: () => ({ restorable: [] }) },
    syncDormancyWithRoster: () => {}, checkRestartPending: () => {}, settlePooledSpawn: (_r, _o, go) => go(), poolWakeRetry: {},
    spawnRefusalReason: (r) => r.error, logSpawnRefusal: () => {}, providerEmitsSessionStart: () => false, reportSpawnOutcome,
    restoreDormancyAfterRefusedSpawn, agentsToRestoreAfterRefusedSpawn: () => [], rosterIdsOf: () => [], nextOpenCard: () => undefined, liveTimings: () => ({})
  });
  const ipc = {};
  const endAgentSession = run('let endAgentSessionImpl;\n' + slice("ipcMain.handle('pty:kill'", 'if (a === agentId) killPtySession(ptyId); };') + '\nreturn endAgentSessionImpl;', {
    ipcMain: { handle: (channel, fn) => { ipc[channel] = fn; } }, ptyToAgent, agentJobManager: { markSessionEnded: () => {} }, ptyManager, teardownPty, launchPacer
  });
  run(slice('ptyManager.setExitHandler(', "reason: 'PTY exited on its own' });\n});"), {
    ptyManager, externalRestartQuitting: false, ptyToAgent, teardownPty, launchPacer, bootResume, spawnStallWatch, hive,
    poolStartupLifecycle: { exited: () => null }, pendingInstallRelaunch: new Map()
  });
  t.after(() => { for (const p of ptyManager.list()) ptyManager.kill(p.id); });
  return {
    s, ptyManager, endAgentSession,
    ptyKill: (id) => ipc['pty:kill']({}, id),
    /** Ask for a launch and let everything that can start without a poll start. */
    launch: async (ptyId, agentId, outcome) => { const done = spawnAgentCore({ id: ptyId, hive: { id: agentId }, outcome }, null); done.catch(() => {}); await flush(); return done.then.bind(done); },
    /** One 500 ms poll with the clock left alone, so nothing frees by the time limit. */
    poll: async () => { for (const fn of s.ticks.splice(0)) fn(); await flush(); },
    /** The session reads a line and exits on its own; resolves once Camp has torn it down. */
    exitOnItsOwn: async (id) => { const torn = new Promise((r) => { onTorn = (gone) => { if (gone === id) r(); }; }); ptyManager.write(id, '\r'); await torn; await flush(); }
  };
}

const ENDS = {
  'pty:kill': (r) => { r.ptyKill('pty-a'); },
  'archive_agent endSession': (r) => { r.endAgentSession('a'); },
  'a bare ptyManager.kill with no teardown (breaker, limits, nudges, pool)': (r) => { r.ptyManager.kill('pty-a'); },
  'an exit on its own': (r) => r.exitOnItsOwn('pty-a')
};
for (const [how, end] of Object.entries(ENDS)) {
  test('a starting session ended by ' + how + ' gives its slot to the next launch by the next poll', { skip: !POSIX }, async (t) => {
    const r = rig(t);
    await r.launch('pty-a', 'a');
    await r.launch('pty-b', 'b');
    await r.poll();
    assert.deepEqual(r.s.started, ['pty-a'], 'b waits while a is starting');
    await end(r);
    await r.poll();
    assert.deepEqual(r.s.started, ['pty-a', 'pty-b']);
  });
}

for (const outcome of ['throw', 'refuse']) {
  test('a spawn that ends in ' + outcome + ' leaves the slot free', { skip: !POSIX }, async (t) => {
    const r = rig(t);
    await r.launch('pty-a', 'a', outcome);
    await r.launch('pty-b', 'b');
    assert.deepEqual(r.s.started, ['pty-a', 'pty-b']);
  });
}

test('a replacement launch keeps its slot when the same agent\'s old PTY goes away', { skip: !POSIX }, async (t) => {
  const r = rig(t);
  await r.launch('pty-a1', 'a');
  r.s.checkIns.set('a', r.s.now);
  r.s.now += 1000;
  await r.launch('pty-a2', 'a');
  await r.launch('pty-b', 'b');
  assert.deepEqual(r.s.started, ['pty-a1', 'pty-a2']);
  await r.exitOnItsOwn('pty-a1');
  await r.poll();
  assert.deepEqual(r.s.started, ['pty-a1', 'pty-a2'], 'the old exit frees nothing');
  r.s.now += 1000;
  r.s.checkIns.set('a', r.s.now);
  await r.poll();
  assert.deepEqual(r.s.started, ['pty-a1', 'pty-a2', 'pty-b']);
});

test('a respawn on the same PTY id gets its own slot, not the killed session\'s', { skip: !POSIX }, async (t) => {
  const r = rig(t);
  await r.launch('pty-a', 'a');
  r.ptyKill('pty-a');
  await r.launch('pty-a', 'a');
  assert.deepEqual(r.s.started, ['pty-a', 'pty-a'], 'the dead session does not hold up its replacement');
  await r.launch('pty-b', 'b');
  await r.poll();
  assert.deepEqual(r.s.started, ['pty-a', 'pty-a'], 'the replacement holds the slot');
  r.ptyKill('pty-a');
  await r.poll();
  assert.deepEqual(r.s.started, ['pty-a', 'pty-a', 'pty-b']);
});

test('a live session that never lists its tools holds the slot only to the limit', { skip: !POSIX }, async (t) => {
  const r = rig(t);
  await r.launch('pty-a', 'a');
  await r.launch('pty-b', 'b');
  r.s.now += HOLD_MS - 1;
  await r.poll();
  assert.deepEqual(r.s.started, ['pty-a']);
  r.s.now += 1;
  await r.poll();
  assert.deepEqual(r.s.started, ['pty-a', 'pty-b']);
});
