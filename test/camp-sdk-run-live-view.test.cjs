'use strict';
/** A live Agent SDK wake must read as working everywhere the floor reads activity: fleet.json (activity fields),
 *  the renderer's live cards, and the model the headless child runs on (the tier pick, not the static config). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const { AgentSdkScheduler, fleetActivity, fleetActivityFor, sdkWakeActivity, sdkWakeModel, sdkWakeModelFor, SDK_WAKE_STALL_MS } = loadTs('src/main/agentSdkScheduler.ts');
const { sdkAgentView, sdkCardStatus, sdkStateSnapshot } = loadTs('src/shared/sdkAgentView.ts');

const NOW = 1_000_000_000;
const SEC = 1000;

test('a wake in flight makes fleet activity read as working, not activity unknown', () => {
  // Squirtle's shape at 21:35Z: a codex-tagged registry row with no transcript usage, streaming headless.
  const sdk = { running: true, lastStreamAt: NOW - 5 * SEC, queuedMessageIds: [], stalled: false };
  assert.deepEqual(fleetActivity({ provider: 'codex', hasUsage: false, usageTs: undefined, sdk, now: NOW }),
    { lastActiveSecAgo: 5, activityUnknown: false });
});

test('with no wake in flight the codex fallback is unchanged', () => {
  assert.deepEqual(fleetActivity({ provider: 'codex', hasUsage: false, usageTs: undefined, sdk: undefined, now: NOW }),
    { lastActiveSecAgo: null, activityUnknown: true });
});

test('the newer of the transcript and the live stream sets the activity age', () => {
  const sdk = { running: true, lastStreamAt: NOW - 9 * SEC, queuedMessageIds: [], stalled: false };
  assert.equal(fleetActivity({ provider: 'claude', hasUsage: true, usageTs: NOW - 2 * SEC, sdk, now: NOW }).lastActiveSecAgo, 2);
  assert.equal(fleetActivity({ provider: 'claude', hasUsage: true, usageTs: NOW - 20 * SEC, sdk, now: NOW }).lastActiveSecAgo, 9);
});

test('a running wake reported by the real scheduler reaches fleet activity while it is in flight', async () => {
  let release;
  const inflight = new Promise((resolve) => { release = resolve; });
  let now = NOW;
  const task = { id: 'camp-sdk-run-not-shown-working', assignee: 'squirtle', status: 'todo' };
  const sched = new AgentSdkScheduler({
    enrolled: () => ['squirtle'],
    cwdOf: () => '/tmp/squirtle-worktree',
    tasks: () => [task],
    inbox: () => [],
    prompt: () => 'wake',
    wake: () => inflight.then(() => ({ ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false })),
    pane: () => {},
    log: () => {},
    now: () => now
  });
  const tick = sched.tick();
  now += 3 * SEC;
  const activity = sdkWakeActivity(sched, 'squirtle', now);
  assert.equal(activity.running, true);
  assert.deepEqual(fleetActivity({ provider: 'codex', hasUsage: false, usageTs: undefined, sdk: activity, now }),
    { lastActiveSecAgo: 3, activityUnknown: false });
  // The renderer reads the same wake through the snapshot the IPC serves.
  const view = sdkAgentView('squirtle', sdkStateSnapshot(['squirtle'], sched, now));
  assert.equal(view.status, 'working');
  release();
  await tick;
  assert.equal(sdkWakeActivity(sched, 'squirtle', now).running, false);
});

test('a live card for an SDK agent with a running wake shows working, whatever its hook status says', () => {
  const working = sdkAgentView('a1', { enrolled: ['a1'], wakes: { a1: { running: true, lastStreamAt: 1, queuedMessageIds: [], stalled: false } } });
  assert.equal(sdkCardStatus('idle', working), 'working');
  const dormant = sdkAgentView('a1', { enrolled: ['a1'], wakes: {} });
  assert.equal(sdkCardStatus('idle', dormant), 'idle');
  assert.equal(sdkCardStatus('idle', sdkAgentView('a2', { enrolled: ['a1'], wakes: {} })), 'idle');
});

test('the SDK child runs on the tier pick when its provider is claude', () => {
  const pick = { provider: 'claude', model: 'claude-haiku-5-5' };
  assert.equal(sdkWakeModel(pick, 'claude-sonnet-5-6'), 'claude-haiku-5-5');
});

test('agentSdkModels is only the fallback when the pick is not a claude model or there is none', () => {
  assert.equal(sdkWakeModel({ provider: 'codex', model: 'gpt-6.2-sol' }, 'claude-sonnet-5-6'), 'claude-sonnet-5-6');
  assert.equal(sdkWakeModel(null, 'claude-sonnet-5-6'), 'claude-sonnet-5-6');
  assert.equal(sdkWakeModel(undefined, undefined), undefined);
  assert.equal(sdkWakeModel({ provider: 'claude', model: '  ' }, 'claude-sonnet-5-6'), 'claude-sonnet-5-6');
});

test('a stalled wake shows waiting on the live card, not working', () => {
  const stalled = sdkAgentView('a1', { enrolled: ['a1'], wakes: { a1: { running: true, lastStreamAt: 1, queuedMessageIds: [], stalled: true } } });
  assert.equal(stalled.status, 'working');
  assert.equal(sdkCardStatus('idle', stalled), 'waiting');
});

test('with usage present and no wake in flight, fleet activity reads the transcript age', () => {
  const sdk = { running: false, lastStreamAt: null, queuedMessageIds: [], stalled: false };
  assert.deepEqual(fleetActivity({ provider: 'codex', hasUsage: true, usageTs: NOW - 3 * SEC, sdk, now: NOW }),
    { lastActiveSecAgo: 3, activityUnknown: false });
});

test('a wake past the stall threshold is stalled in the scheduler and its fleet activity age is the stream age', async () => {
  let release;
  const inflight = new Promise((resolve) => { release = resolve; });
  let now = NOW;
  const sched = new AgentSdkScheduler({
    enrolled: () => ['squirtle'],
    cwdOf: () => '/tmp/squirtle-worktree',
    tasks: () => [{ id: 'c1', assignee: 'squirtle', status: 'todo' }],
    inbox: () => [],
    prompt: () => 'wake',
    wake: () => inflight.then(() => ({ ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false })),
    pane: () => {},
    log: () => {},
    now: () => now
  });
  const tick = sched.tick();
  now += SDK_WAKE_STALL_MS + 1000;
  const view = sdkAgentView('squirtle', sdkStateSnapshot(['squirtle'], sched, now));
  assert.equal(view.stalled, true);
  assert.equal(sdkCardStatus('idle', view), 'waiting');
  const fleet = fleetActivityFor('squirtle', 'codex', undefined, now, sched);
  assert.equal(fleet.activityUnknown, false);
  assert.equal(fleet.lastActiveSecAgo, Math.round((SDK_WAKE_STALL_MS + 1000) / SEC));
  release();
  await tick;
});

test('fleetActivityFor reads the live scheduler for the in-flight wake and falls back to the transcript otherwise', () => {
  const idle = { isRunning: () => false, lastStreamAt: () => null, queuedMessageIds: () => [] };
  assert.deepEqual(fleetActivityFor('a1', 'codex', undefined, NOW, idle), { lastActiveSecAgo: null, activityUnknown: true });
  const live = { isRunning: () => true, lastStreamAt: () => NOW - 4 * SEC, queuedMessageIds: () => [] };
  assert.deepEqual(fleetActivityFor('a1', 'codex', undefined, NOW, live), { lastActiveSecAgo: 4, activityUnknown: false });
});

function modelDeps(over = {}) {
  const calls = { roster: 0, choose: [], errors: [] };
  const deps = {
    configured: () => 'claude-sonnet-5-6',
    localOnly: () => false,
    roster: () => { calls.roster += 1; return [{ id: 'boss', isGod: true, current: { provider: 'claude', model: 'claude-opus-5-5' } }, { id: 'w1', isGod: false }]; },
    choose: (req) => { calls.choose.push(req); return { entry: { provider: 'claude', model: 'claude-haiku-5-5' } }; },
    onError: (id, e) => calls.errors.push([id, e]),
    ...over
  };
  return { deps, calls };
}

test('the Boss in SDK mode picks on its god tier walk (isGod from the roster), a worker does not', () => {
  const { deps, calls } = modelDeps();
  assert.equal(sdkWakeModelFor('boss', deps), 'claude-haiku-5-5');
  assert.equal(calls.choose[0].isGod, true);
  assert.equal(sdkWakeModelFor('w1', deps), 'claude-haiku-5-5');
  assert.equal(calls.choose[1].isGod, false);
});

test('the roster is read once per wake and the picker is silent (no boss mail on an ignored pin)', () => {
  const { deps, calls } = modelDeps();
  sdkWakeModelFor('boss', deps);
  assert.equal(calls.roster, 1);
  assert.equal(calls.choose[0].report, false);
});

test('a throwing pick falls back to the configured model and reports the error, without throwing', () => {
  const { deps, calls } = modelDeps({ choose: () => { throw new Error('walk broke'); } });
  assert.equal(sdkWakeModelFor('w1', deps), 'claude-sonnet-5-6');
  assert.equal(sdkWakeModelFor('w1', deps), 'claude-sonnet-5-6');
  assert.equal(calls.errors.length, 2, 'every throw is reported to onError; index.ts logs only the first per agent');
});

test('a local-only agent keeps its configured model and never touches the picker', () => {
  const { deps, calls } = modelDeps({ localOnly: () => true });
  assert.equal(sdkWakeModelFor('w1', deps), 'claude-sonnet-5-6');
  assert.equal(calls.choose.length, 0);
});

test('the roster names a running or stalled headless wake, and index.ts wires the SDK model through the deps', () => {
  const hive = hiveSource();
  assert.match(hive, /headless wake STALLED/);
  assert.match(hive, /headless wake running/);
  const index = indexSource();
  assert.match(index, /sdkWakeModelFor\(agentId, \{/);
  assert.match(index, /choose: \(req\) => agentPicker\.choose\(req\)/);
  assert.match(index, /fleetActivityFor\(id, a\.provider, u, now, agentSdkScheduler\)/);
});
