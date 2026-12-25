'use strict';

/**
 * camp-cardctx-review-followups: the restart-pending review's should-fix items.
 * f1 a doing card whose assignee never wakes is reported to the Boss instead of holding
 * the switch in silence; f2 a spawn in flight (fetch, worktree add) counts as maintenance;
 * f4 the switch prechecks the whole restart (build SHA, rollback image) before holding
 * work; f5d the banner names who holds a tool call, merge or autobuild; f6 the coverage the
 * first round lacked; f7 an agent parked at its prompt with no doing card is not mid-step.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const {
  RestartPending,
  ToolCallTracker,
  SpawnTracker,
  floorWork,
  floorIdle,
  maintenanceReasons,
  restartPendingLines
} = loadTs('src/main/restartPending.ts');
const { TodoNudger } = loadTs('src/main/todoNudge.ts');
const { campRestartPrecheck, finishCampShutdown } = loadTs('src/main/campRestart.ts');
const { beginCampActivity, campActivityHolders, campActivityInProgress } = loadTs('src/main/campActivity.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const T0 = Date.parse('2026-11-30T05:00:00.000Z');

const card = (id, status = 'todo', assignee = 'bulba') => ({ id, title: `Title ${id}`, assignee, status, dependsOn: [] });
const idleWork = () => ({ working: [], inToolCall: [], maintenance: [] });

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-followups-'));
  t.after(() => rmTree(root));
  return root;
}

/** The switch on a fake clock; timers are recorded, never run on their own. */
function switchHarness(t, { fire = () => ({ ok: true }) } = {}) {
  const root = tmpRoot(t);
  const clock = { now: T0 };
  const fired = [];
  const released = [];
  const mail = [];
  const timers = [];
  let rechecks = 0;
  const sw = new RestartPending({
    root: () => root,
    fire: (by) => { fired.push(by); return fire(by); },
    released: () => released.push(true),
    mailBoss: (subject, body) => mail.push({ subject, body }),
    log: () => {},
    now: () => new Date(clock.now),
    timer: (fn, ms) => { const e = { fn, ms, cleared: false }; timers.push(e); return () => { e.cleared = true; }; },
    recheck: () => { rechecks++; }
  });
  return { root, sw, clock, fired, released, mail, timers, rechecks: () => rechecks };
}

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const body = (src, start, end = '\n}\n') => {
  const at = src.indexOf(start);
  assert.ok(at >= 0, `missing ${start}`);
  return src.slice(at, src.indexOf(end, at));
};

// ---- f2: a spawn in flight -------------------------------------------------

test('f2: SpawnTracker holds an agent from begin until every spawn of it is released', async () => {
  const s = new SpawnTracker();
  const a = s.begin('bulba');
  const b = s.begin('bulba');
  s.begin('squirt');
  assert.deepEqual(s.active(), ['bulba', 'squirt']);
  a();
  a();
  assert.deepEqual(s.active(), ['bulba', 'squirt'], 'a release runs once; the second spawn of bulba still runs');
  b();
  assert.deepEqual(s.active(), ['squirt']);
});

test('f2: a spawn in flight is maintenance, so the floor is not idle mid-checkout', () => {
  const reasons = maintenanceReasons({ mergesBy: [], autobuild: null, spawning: ['bulba'], wrapUp: false });
  assert.match(reasons.join(' '), /bulba/);
  assert.equal(floorIdle({ working: [], inToolCall: [], maintenance: reasons }), false);
  assert.deepEqual(maintenanceReasons({ mergesBy: [], autobuild: null, spawning: [], wrapUp: false }), []);
});

test('f2: main counts every spawn at its one door and both restart paths read the count', async () => {
  const src = indexSource();
  // spawnAgentCore is the stall-watch wrapper; the counted door is spawnAgentCoreRaw (split in f6c967e0c).
  const wrapper = body(src, 'async function spawnAgentCore(');
  assert.match(wrapper, /spawnAgentCoreRaw\(/, 'the wrapper delegates to the counted door');
  const door = body(src, 'async function spawnAgentCoreRaw(');
  assert.match(door, /admitSpawn\(/);
  assert.match(src, /begin: \(key\) => spawns\.begin\(key\)/, 'the gate counts the start in the tracker');
  assert.match(door, /finally/);
  assert.equal(src.match(/await spawnAgentProcess\(/g)?.length, 1, 'spawnAgentProcess has one caller: the door');
  assert.match(body(src, 'function currentFloorWork('), /spawning: spawns\.active\(\)/);
  assert.match(body(src, 'const campSettling = '), /spawning: spawns\.active\(\)/);
  assert.match(body(src, 'const campRestarts = ', '\n});\n'), /settling: campSettling/);
});

// ---- f4: precheck the whole restart -----------------------------------------

function installFixture(t) {
  const root = tmpRoot(t);
  const installDir = path.join(root, '.local/share/pokecamp');
  const builds = path.join(installDir, 'builds');
  const oldImage = path.join(builds, `PokeCamp-${OLD_SHA}.AppImage`);
  const newImage = path.join(builds, `PokeCamp-${NEW_SHA}.AppImage`);
  fs.mkdirSync(builds, { recursive: true });
  for (const image of [oldImage, newImage]) fs.writeFileSync(image, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.symlinkSync(newImage, path.join(installDir, 'current.AppImage'));
  return { installDir, oldImage, newImage, opts: { platform: 'linux', packaged: true, appImage: oldImage, installDir, oldSha: OLD_SHA } };
}

test('f4: the restart precheck refuses no embedded SHA and no rollback image, as the restart would', (t) => {
  const f = installFixture(t);
  assert.deepEqual(campRestartPrecheck(f.opts), { ok: true });
  assert.match(campRestartPrecheck({ ...f.opts, packaged: false }).error, /dev build/i);
  assert.match(campRestartPrecheck({ ...f.opts, appImage: undefined }).error, /appimage/i);
  assert.match(campRestartPrecheck({ ...f.opts, oldSha: undefined }).error, /embedded build SHA/);
  fs.rmSync(f.oldImage);
  assert.match(campRestartPrecheck(f.opts).error, /rollback/i);
});

test('f4: setting the shutdown switch no longer runs the restart precheck; restart_camp still does', async () => {
  const src = indexSource();
  const set = body(src, 'function setRestartPending(');
  assert.doesNotMatch(set, /campRestartPrecheck\(/);
  assert.match(body(read('src/main/campRestart.ts'), '  async request(', '\n  }\n'), /campRestartPrecheck\(/, 'one check for both paths');
});

// ---- f5d: name who holds the floor ------------------------------------------

test('f5d: the banner names who holds a tool call, a merge or an autobuild', (t) => {
  const h = switchHarness(t);
  h.sw.set('chief', [], { working: [], inToolCall: ['squirt'], maintenance: ['A merge by charm is in progress.'] }, 'shutdown');
  const lines = restartPendingLines(h.sw.state()).join('\n');
  assert.match(lines, /squirt/);
  assert.match(lines, /charm/);
  assert.doesNotMatch(lines, /Waiting for open tool calls, a merge or an autobuild/);
});

test('f5d: a merge marker records the agent that started it', async (t) => {
  const root = tmpRoot(t);
  const done = beginCampActivity(root, 'merge', 'charm');
  assert.deepEqual(campActivityHolders(root, 'merge'), ['charm']);
  assert.equal(campActivityInProgress(root, 'merge'), true);
  done();
  assert.deepEqual(campActivityHolders(root, 'merge'), []);
  assert.equal(campActivityInProgress(root, 'merge'), false);
});

test('f5d: maintenance reasons name the merge holder and where the autobuild runs', async () => {
  const queue = maintenanceReasons({ mergesBy: ['charm'], autobuild: 'queue', spawning: [], wrapUp: true }).join(' ');
  assert.match(queue, /merge by charm/);
  assert.match(queue, /Camp's autobuild/);
  assert.match(queue, /Wrap-up/);
  assert.match(maintenanceReasons({ mergesBy: [], autobuild: 'lock', spawning: [], wrapUp: false }).join(' '), /outside Camp/);
});

test('f5d: the merge tool marks its activity with the calling agent', async () => {
  assert.match(read('src/main/campTools.ts'), /beginCampActivity\(context\.hiveRoot, 'merge', context\.agentId\)/);
});

// ---- f6: coverage the first round lacked -----------------------------------

test('f6: the switch never restarts while any agent works, whatever else is idle', (t) => {
  const h = switchHarness(t);
  const base = { bossId: 'chief', agents: { bulba: {}, squirt: {}, chief: {} }, maintenance: [] };
  const states = [
    floorWork({ ...base, live: [{ agentId: 'bulba', idle: false }], tasks: [], inToolCall: [] }),
    floorWork({ ...base, live: [{ agentId: 'chief', idle: false }], tasks: [], inToolCall: [{ agentId: 'chief' }] }),
    { ...floorWork({ ...base, live: [], tasks: [], inToolCall: [] }), maintenance: maintenanceReasons({ mergesBy: [], autobuild: null, spawning: ['bulba'], wrapUp: false }) }
  ];
  h.sw.set('chief', [], states[0], 'shutdown');
  for (const s of states) assert.equal(h.sw.check(s), false, JSON.stringify(s));
  assert.deepEqual(h.fired, [], 'never fired over a working agent');
  assert.equal(h.sw.check(floorWork({ ...base, live: [{ agentId: 'bulba', idle: true }], tasks: [card('b1', 'blocked', 'bulba')], inToolCall: [] })), true);
});

test('f6: the switch shuts down through the shutdown path, never restarts and never with force', () => {
  const src = indexSource();
  const fire = /fire: \(by[^)]*\) => (.+)\n/.exec(body(src, 'restartPending = new RestartPending({', '\n});'))?.[1] ?? '';
  assert.match(fire, /shutdownCampNow\(/);
  assert.doesNotMatch(fire, /restartCampNow\(|force/);
});

test('f6: tool calls are tracked live from the hook stream', async (t) => {
  const home = tmpRoot(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'jim-1', name: 'Jim', provider: 'claude', cwd: home });
  const calls = new ToolCallTracker();
  const server = new HookServer(hive, () => null, () => ({}), undefined, undefined, (agentId, event) => calls.note(agentId, event));
  const hook = (hook_event_name, extra = {}) => server.handle({ agent_id: 'jim-1', session_id: 's1', hook_event_name, ...extra });
  await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.deepEqual(calls.active(), ['jim-1']);
  await hook('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.deepEqual(calls.active(), []);
  await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  await hook('Stop');
  assert.deepEqual(calls.active(), [], 'a Stop closes a call its PostToolUse never reported');
});

test('f6: a restart that aborts after wrap-up began reports the error once, unless superseded', async () => {
  const aborted = [];
  const abort = (e) => aborted.push(e);
  await finishCampShutdown({ complete: async () => ({ ok: false, error: 'An autobuild is in progress.' }) }, () => true, abort);
  assert.deepEqual(aborted, ['An autobuild is in progress.']);
  await finishCampShutdown({ complete: async () => ({ ok: true }) }, () => true, abort);
  await finishCampShutdown({ complete: async () => ({ ok: false, error: 'late' }) }, () => false, abort);
  assert.deepEqual(aborted, ['An autobuild is in progress.'], 'a success or a superseded shutdown aborts nothing');
  await finishCampShutdown({ complete: async () => { throw new Error('watchdog died'); } }, () => true, abort);
  assert.match(aborted.at(-1), /watchdog died/);
});

test('f6: an aborted restart after wrap-up clears the switch and releases the held work', async (t) => {
  const src = indexSource();
  const finish = body(src, 'function finishClosingTime(');
  assert.match(finish, /finishCampShutdown\(/);
  assert.match(finish, /restartPending\.cancel\('harness', 'restart aborted'\)/);
  const h = switchHarness(t);
  h.sw.set('chief', [], idleWork(), 'shutdown');
  assert.deepEqual(h.fired, ['chief'], 'wrap-up started');
  assert.equal(h.sw.cancel('harness', 'restart aborted'), true);
  assert.equal(h.sw.isOn(), false);
  assert.equal(h.released.length, 1);
});

// ---- f7: parked at the prompt ----------------------------------------------

function nudger() {
  return new TodoNudger({
    facts: () => ({ eligible: false, hasMail: false, cards: [] }),
    nudge: () => false,
    ignored: () => {},
    close: () => false,
    scheduler: { set: () => 0, clear: () => {} }
  });
}

test('f7: an agent with no doing card whose last hook is an idle Notification is at rest', async () => {
  const n = nudger();
  n.begin('scorb', []);
  assert.equal(n.atRest('scorb', false), false, 'a fresh session is not at rest until it says so');
  n.noteHook('scorb', 'Notification', 'Claude is waiting for your input');
  assert.equal(n.atRest('scorb', false), true);
  assert.equal(n.atRest('scorb', true), false, 'a doing card still counts as work');
  n.noteHook('scorb', 'PreToolUse');
  assert.equal(n.atRest('scorb', false), false, 'a turn started since');
  n.noteHook('scorb', 'Notification', 'Claude is waiting for your input');
  n.noteHook('scorb', 'Notification', 'Claude needs your permission to use Bash');
  assert.equal(n.atRest('scorb', false), false, 'a permission prompt is a turn waiting on a human');
  n.noteHook('scorb', 'Stop');
  assert.equal(n.atRest('scorb', true), true, 'a Stop is rest, doing card or not');
});

test('f7: restart_camp, the switch and the clone release share one at-rest check', () => {
  const src = indexSource();
  // The worker at-rest check lives in campWorkerBlockers, which restart_camp and the shutdown both call.
  assert.match(body(src, 'function campWorkerBlockers('), /agentAtRest\(/);
  const restarts = body(src, 'const campRestarts = ', '\n});\n');
  assert.match(restarts, /campWorkerBlockers\(/);
  assert.doesNotMatch(restarts, /todoNudger\.isIdle\(/);
  assert.match(body(src, 'function currentFloorWork('), /agentAtRest\(/);
  assert.match(src, /hive\.setAgentAtRestSource\(\(id\) => agentAtRest\(id\)\)/);
});
