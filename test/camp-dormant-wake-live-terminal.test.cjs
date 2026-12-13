'use strict';

/**
 * camp-dormant-wake-live-terminal: main ended Bulbasaur's session the dormant way
 * (registry dormant, PTY gone) but the renderer kept it on the floor, so a wake
 * request was refused "on the floor with a live terminal", its queued nudge sat in
 * a cooldown hold and restart_agent said "unknown session activity". Main owns
 * whether a session is live; these pin that the renderer follows it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { dormantWakeReason, wakeRequestPlan } = loadTs('src/shared/dormantWake.ts');
const { sleepFromLists } = loadTs('src/renderer/src/store/sleepLists.ts');
const { createAgentRestarter } = loadTs('src/main/agentRestart.ts');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const floorAgent = (over = {}) => ({ id: 'bulb', name: 'Bulbasaur', ptyId: 'pty-old', status: 'idle', action: 'thinking', ...over });

// ── the renderer's floor follows main's dormancy ─────────────────────────────

test('a dormant session leaves the floor for the restorable list, so its card or mail wakes it', () => {
  const s = { agents: [floorAgent(), { id: 'god', ptyId: 'pty-god' }], restorableAgents: [], queueHolds: { bulb: 'cooldown', god: 'busy' } };
  const next = sleepFromLists(s, 'bulb', { ptyId: 'pty-old' });
  assert.ok(next, 'the stale floor entry is put to sleep');
  assert.deepEqual(next.agents.map((a) => a.id), ['god']);
  assert.deepEqual(next.restorableAgents.map((a) => a.id), ['bulb']);
  assert.equal(next.restorableAgents[0].action, 'dormant');
  // The dormant poll then wakes it for a todo card or for direct mail.
  assert.ok(dormantWakeReason('bulb', [{ id: 'snip', assignee: 'bulb', status: 'todo' }], []));
  assert.ok(dormantWakeReason('bulb', [], [{ id: 'm1', to: 'bulb', from: 'god' }]));
});

test('putting an agent to sleep releases its queue hold instead of leaving it held forever', () => {
  const s = { agents: [floorAgent()], restorableAgents: [], queueHolds: { bulb: 'cooldown', god: 'busy' } };
  const next = sleepFromLists(s, 'bulb', { ptyId: 'pty-old' });
  assert.deepEqual(next.queueHolds, { god: 'busy' });
});

test('a dormant notice for an older session never puts a newer one to sleep', () => {
  const s = { agents: [floorAgent({ ptyId: 'pty-new' })], restorableAgents: [], queueHolds: {} };
  assert.equal(sleepFromLists(s, 'bulb', { ptyId: 'pty-old' }), null);
});

test('sleeping an agent that is already asleep keeps one restorable entry and can still mark it rewaking', () => {
  const s = { agents: [], restorableAgents: [floorAgent({ action: 'dormant' })], queueHolds: {} };
  assert.equal(sleepFromLists(s, 'bulb', {}), null, 'nothing to change');
  const next = sleepFromLists(s, 'bulb', { rewaking: true });
  assert.equal(next.restorableAgents.length, 1);
  assert.equal(next.restorableAgents[0].rewaking, true);
});

// ── wake requests read main's session list, not the renderer's terminal ──────

test('a wake request for an agent whose floor terminal main no longer runs sleeps it and wakes it', () => {
  assert.deepEqual(wakeRequestPlan({ floorPtyId: 'pty-old', livePtyIds: ['pty-god'], restorable: false }), { sleepFirst: true });
});

test('a wake request for a dormant agent wakes it', () => {
  assert.deepEqual(wakeRequestPlan({ floorPtyId: undefined, livePtyIds: [], restorable: true }), { sleepFirst: false });
});

test('a wake request is refused only for a session main really runs, or an agent not on this floor', () => {
  assert.match(wakeRequestPlan({ floorPtyId: 'pty-old', livePtyIds: ['pty-old'], restorable: false }).refuse, /live terminal/);
  assert.match(wakeRequestPlan({ floorPtyId: undefined, livePtyIds: [], restorable: false }).refuse, /not on this floor/);
});

// ── restart_agent on a dormant agent ─────────────────────────────────────────

test('restart_agent on a dormant agent does not ask for force over unknown session activity', async () => {
  const E = { provider: 'claude', model: 'opus' };
  const calls = [];
  const restarter = createAgentRestarter({
    now: () => 1_000_000,
    bossId: () => 'god',
    recentActivityMs: () => 5 * 60_000,
    agent: (id) => (id === 'bulb' ? { id, isGod: false, current: E, ladder: [E], dormant: true } : id === 'god' ? { id, isGod: true, current: E, ladder: [E] } : null),
    currentCard: () => ({ id: 'snip', status: 'todo' }),
    choices: () => [E],
    writeHandoff: async () => { calls.push('handoff'); },
    stopTree: async () => { calls.push('stop'); return true; },
    startFresh: async () => { calls.push('start'); return true; },
    appendLog: () => {},
    noteCard: () => {}
  });
  const res = await restarter.restart('god', { agentId: 'bulb', reason: 'dormant with a todo card' });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(calls, ['handoff', 'stop', 'start']);
});

// ── wiring: every dormant teardown reaches the renderer ──────────────────────

test('teardownPty tells the renderer when it ends a session the dormant way', () => {
  const src = indexSource();
  const body = src.slice(src.indexOf('function teardownPty('), src.indexOf('// 2) Remove the isolated worktree'));
  assert.match(body, /if \(opts\.dormant\)[\s\S]*send\('hive:agentDormant', \{ agentId, ptyId: id \}\)/);
  assert.match(read('src/preload/index.ts'), /onHiveAgentDormant[\s\S]*'hive:agentDormant'/);
});

test('the renderer sleeps the agent named by a dormant notice, keyed to that session', () => {
  const src = read('src/renderer/src/hooks/useHive.ts');
  assert.match(src, /onHiveAgentDormant\?\.\(\(\{ agentId, ptyId \}\) => \{[\s\S]*?disposeTerminal\(ptyId\);[\s\S]*?sleepAgent\(agentId, \{ ptyId \}\)/);
});

test('the wake-request loop asks main which sessions are live', () => {
  const src = read('src/renderer/src/hooks/useHive.ts');
  const loop = src.slice(src.indexOf('hiveTakeWakeRequests()'), src.indexOf('const dormant = useStore.getState().restorableAgents'));
  assert.match(loop, /listPtys\(\)/);
  assert.match(loop, /wakeRequestPlan\(/);
  assert.doesNotMatch(loop, /isTerminalExited/);
});

test('a limit switch whose restart is cancelled still reports the session closed, without a wake', () => {
  const src = indexSource();
  const handler = src.slice(src.indexOf("ipcMain.handle('hive:limitSwitch'"), src.indexOf('/** Polling cadence'));
  assert.match(handler, /if \(!verdict\.run\) \{[\s\S]*?return \{ ok: true, wake: false, error: verdict\.reason \};/);
  const hook = read('src/renderer/src/hooks/useHive.ts');
  const limit = hook.slice(hook.indexOf('onHiveLimitSwitchDue'), hook.indexOf("console.log('[limit] switched'"));
  assert.match(limit, /if \(res\.wake !== false\) wakeDormantAgent\(a\.id, config, true\);/);
});

test('restart_agent tells the restarter when the agent has no live session', () => {
  const src = indexSource();
  const deps = src.slice(src.indexOf('agentRestarter = createAgentRestarter({'), src.indexOf('currentCard: (id) =>', src.indexOf('agentRestarter = createAgentRestarter({')));
  assert.match(deps, /dormant: !v\.live/);
});
