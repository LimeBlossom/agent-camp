'use strict';

/**
 * Card task-20261207223845-2326: a pending restart was held 57 min by Quaxly, a fresh session
 * whose only hook was SessionStart. With no turn event its quiet reading stayed null, so
 * floorWork counted it mid-turn and the floor never idled. A session's quiet now counts from
 * its start, its terminal output counts as activity, an open tool call whose terminal has been
 * silent past a bound no longer holds (unless the agent waits on its own Unity run), and the
 * floor status names why each holder still counts.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { floorWork, floorIdle, ToolCallTracker, PARKED_QUIET_MS, STALE_TOOL_CALL_MS } = loadTs('src/main/restartPending.ts');
const { restartPendingStatus } = loadTs('src/shared/restartPendingStatus.ts');
const { TodoNudger } = loadTs('src/main/todoNudge.ts');

const MIN = 60_000;
const T0 = 1_000_000;
const card = (id, status, assignee) => ({ id, status, assignee });
const base = { bossId: 'chief', agents: { quaxly: {}, bulba: {}, charm: {}, squirt: {}, chief: {} }, inToolCall: [], maintenance: [] };
const nudger = () => new TodoNudger({ readTasks: () => [], hasLiveSession: () => true, nudge: () => {}, scheduler: { set: () => 0, clear: () => {} } });
const read = (p) => fs.readFileSync(p, 'utf8');

test('a fresh session that never started a turn is quiet since it began', () => {
  const n = nudger();
  n.begin('quaxly', [], [], T0);
  assert.equal(n.quietMs('quaxly', T0 + 57 * MIN), 57 * MIN);
  assert.equal(n.quietMs('nobody', T0), null, 'an untracked agent has no reading');
});

test('Quaxly: no doing card, quiet 57 min, not idle, does not hold floorIdle', () => {
  const n = nudger();
  n.begin('quaxly', [], [], T0);
  const work = floorWork({
    ...base,
    live: [{ agentId: 'quaxly', idle: false, quietMs: n.quietMs('quaxly', T0 + 57 * MIN), outputQuietMs: 57 * MIN }],
    tasks: [card('b1', 'blocked', 'quaxly'), card('b2', 'blocked', 'quaxly')]
  });
  assert.deepEqual(work.working, []);
  assert.deepEqual(work.parked, ['quaxly']);
  assert.equal(floorIdle(work), true);
});

test('with no hook reading at all, a silent terminal still parks the session', () => {
  const work = floorWork({ ...base, live: [{ agentId: 'quaxly', idle: false, quietMs: null, outputQuietMs: 57 * MIN }], tasks: [] });
  assert.deepEqual(work.parked, ['quaxly']);
  assert.equal(floorIdle(work), true);
});

test('terminal output keeps a session mid-turn while its hooks are quiet (a long generation)', () => {
  const work = floorWork({ ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 3 * MIN, outputQuietMs: 1000 }], tasks: [] });
  assert.deepEqual(work.parked, []);
  assert.deepEqual(work.working.map((w) => [w.agentId, w.why]), [['bulba', 'mid-turn']]);
});

test('a stale tool-call entry past the bound does not hold', () => {
  const call = { agentId: 'quaxly', tools: ['Bash'], openMs: 57 * MIN };
  const stale = floorWork({ ...base, live: [{ agentId: 'quaxly', idle: false, quietMs: 57 * MIN, outputQuietMs: STALE_TOOL_CALL_MS }], inToolCall: [call], tasks: [] });
  assert.deepEqual(stale.inToolCall, []);
  assert.deepEqual(stale.working, []);
  assert.deepEqual(stale.parked, ['quaxly']);
  assert.equal(floorIdle(stale), true);
  const fresh = floorWork({ ...base, live: [{ agentId: 'quaxly', idle: false, quietMs: 57 * MIN, outputQuietMs: STALE_TOOL_CALL_MS - 1 }], inToolCall: [call], tasks: [] });
  assert.deepEqual(fresh.inToolCall, ['quaxly'], 'inside the bound the call still holds');
  assert.ok(STALE_TOOL_CALL_MS >= PARKED_QUIET_MS, 'a tool call is never judged stale sooner than a quiet prompt');
});

test('a real long tool call still holds: its terminal keeps redrawing, or it waits on an active Unity run', () => {
  const ticking = floorWork({
    ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 40 * MIN, outputQuietMs: 1000 }],
    inToolCall: [{ agentId: 'bulba', tools: ['Bash'], openMs: 40 * MIN }], tasks: []
  });
  assert.equal(floorIdle(ticking), false);
  assert.deepEqual(ticking.inToolCall, ['bulba']);
  const unity = floorWork({
    ...base, live: [{ agentId: 'bulba', idle: false, quietMs: 40 * MIN, outputQuietMs: 40 * MIN }],
    inToolCall: [{ agentId: 'bulba', tools: ['Bash'], openMs: 40 * MIN }],
    unityRuns: [{ agentId: 'bulba', id: 'gt-editmode-1' }], tasks: []
  });
  assert.equal(floorIdle(unity), false, 'a silent terminal is not stale while the agent waits on its own Unity run');
  assert.deepEqual(unity.inToolCall, ['bulba']);
  assert.deepEqual(unity.parked, []);
  const row = unity.working.find((w) => w.agentId === 'bulba');
  assert.equal(row.why, 'in a tool call');
  assert.match(row.detail, /Bash/);
  assert.match(row.detail, /gt-editmode-1/);
});

test('a quiet session waiting on its own Unity run holds without a tracked call', () => {
  const work = floorWork({
    ...base, live: [{ agentId: 'squirt', idle: false, quietMs: 20 * MIN, outputQuietMs: 20 * MIN }],
    unityRuns: [{ agentId: 'squirt', id: 'r1' }], tasks: []
  });
  assert.deepEqual(work.parked, []);
  assert.deepEqual(work.working.map((w) => [w.agentId, w.why]), [['squirt', 'waiting on Unity']]);
});

test('the floor status names why each holder still counts', () => {
  const work = floorWork({
    ...base,
    live: [
      { agentId: 'bulba', idle: false, quietMs: 20_000, outputQuietMs: 20_000 },
      { agentId: 'charm', idle: false, quietMs: 4 * MIN, outputQuietMs: 1000 },
      { agentId: 'squirt', idle: false, quietMs: 30 * MIN, outputQuietMs: 30 * MIN },
      { agentId: 'quaxly', idle: false }
    ],
    inToolCall: [{ agentId: 'charm', tools: ['Bash'], openMs: 4 * MIN }],
    unityRuns: [{ agentId: 'squirt', id: 'r1' }], tasks: []
  });
  const text = restartPendingStatus({ working: work.working });
  assert.match(text, /bulba mid-turn \(quiet 20s\)/);
  assert.match(text, /charm in a tool call \(Bash, open 4m\)/);
  assert.match(text, /squirt waiting on Unity \(run r1\)/);
  assert.match(text, /quaxly mid-turn \(no activity reading\)/);
});

test('ToolCallTracker names each open call and how long the oldest has been open', () => {
  const calls = new ToolCallTracker();
  calls.note('a', 'PreToolUse', 'Bash', 1000);
  calls.note('a', 'PreToolUse', 'Read', 2000);
  assert.deepEqual(calls.calls(61_000), [{ agentId: 'a', tools: ['Bash', 'Read'], openMs: 60_000 }]);
  calls.note('a', 'PostToolUse', 'Bash', 3000);
  assert.deepEqual(calls.calls(62_000), [{ agentId: 'a', tools: ['Read'], openMs: 60_000 }], 'the Bash call closed, the Read call is still open');
  assert.deepEqual(calls.active(), ['a']);
  calls.note('a', 'Stop');
  assert.deepEqual(calls.calls(), []);
});

test('main feeds the floor the terminal quiet, the named open calls and the Unity runs', () => {
  const src = indexSource();
  const body = src.slice(src.indexOf('function currentFloorWork'), src.indexOf('function parkQuietSessions'));
  assert.match(body, /outputQuietMs/);
  assert.match(body, /toolCalls\.calls\(/);
  assert.match(body, /unityRuns: unityBroker\.activeRuns\(\)/);
  assert.match(src, /toolCalls\.note\(agentId, event, tool\b/);
  assert.match(read('src/main/hooks.ts'), /this\.onEvent\?\.\([^;]*p\.tool_name\b/);
});
