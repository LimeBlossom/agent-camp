'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { standupProblems, stalledAgents, fleetLimitHold, runOpsStandup, STANDUP_STALL_SEC } = loadTs('src/main/standupGate.ts');
const { floorSummary, whoLookup } = loadTs('src/main/campTools.ts');
const { setAgentTimeZoneReader } = loadTs('src/main/agentTime.ts');

function state(status = 'doing', age = 3 * 3600) {
  return {
    fleet: { agents: [{ id: 'worker', name: 'Worker', isGod: false, dormant: false, breaker: 'healthy', lastActiveSecAgo: age, inboxBacklog: 0 }] },
    tasks: { tasks: [{ id: 'current', status, assignee: 'worker', title: 'Recover me' }] }
  };
}

test('stall default is 45 minutes', () => assert.equal(STANDUP_STALL_SEC, 45 * 60));

for (const status of ['doing', 'todo']) {
  test(`standup marks an inactive ${status} assignee STALLED and names agent/card`, () => {
    const { fleet, tasks } = state(status);
    const report = standupProblems(fleet, tasks).join('\n');
    assert.match(report, /STALLED/);
    assert.match(report, /worker/);
    assert.match(report, /current/);
  });

  test(`floor marks an inactive ${status} assignee STALLED`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-stalled-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { fleet, tasks } = state(status);
    fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify(fleet));
    fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(tasks));
    const result = floorSummary({ hiveRoot: root });
    assert.equal(result.ok, true);
    assert.match(result.summary.split('\n').find(line => line.includes('[worker]')), /STALLED/);
  });
}

for (const status of ['doing', 'todo', 'blocked', 'done']) {
  test(`standup does not flag recent or non-runnable work (${status})`, () => {
    const recent = state(status, 60);
    assert.deepEqual(standupProblems(recent.fleet, recent.tasks), []);
    if (status === 'blocked' || status === 'done') {
      const old = state(status);
      assert.deepEqual(standupProblems(old.fleet, old.tasks), []);
    }
  });
}

test('a limit-held agent is listed with its hold and reset time in local time, never as STALLED', t => {
  setAgentTimeZoneReader(() => 'America/Chicago');
  t.after(() => setAgentTimeZoneReader(null));
  const resetAt = Date.parse('2026-12-22T11:05:00Z');
  const { fleet, tasks } = state();
  Object.assign(fleet.agents[0], { engine: 'codex', hold: 'limit-wait', quotaBlocked: true, resetAt });
  const held = 'held at its codex usage limit until 2026-12-22 05:05 CST';
  assert.deepEqual(standupProblems(fleet, tasks, undefined, resetAt - 1), [`current: doing, worker ${held} (do not restart)`]);
  assert.equal(stalledAgents(fleet, tasks, undefined, resetAt - 1).size, 0);
  assert.match(standupProblems(fleet, tasks, undefined, resetAt).join('\n'), /current: STALLED/, 'after the reset time a silent agent is stalled as before');
  assert.equal(stalledAgents(fleet, tasks, undefined, resetAt).get('worker'), 'current');

  fleet.agents[0].inboxBacklog = 2;
  assert.ok(standupProblems(fleet, tasks, undefined, resetAt - 1).includes(`worker: 2 unread, quiet 180 min, ${held}`));
  fleet.agents[0].dormant = true;
  assert.deepEqual(standupProblems(fleet, tasks, undefined, resetAt - 1), [`current: doing, assignee worker dormant, ${held}`]);
});

test('a row waiting for a model names that wait, with no usage limit or borrowed reset time', () => {
  const now = Date.parse('2026-12-22T11:00:00Z');
  const waitReason = 'Waiting for the engine set on its card';
  const { fleet, tasks } = state();
  // The row borrows the current engine's exhaustion as resetAt; it may be past or future.
  for (const resetAt of [null, now - 1, now + 1]) {
    Object.assign(fleet.agents[0], { engine: 'claude', hold: 'limit-wait', waitReason, resetAt });
    assert.equal(fleetLimitHold(fleet.agents[0], now), `held: ${waitReason}`);
    assert.deepEqual(standupProblems(fleet, tasks, undefined, now), [`current: doing, worker held: ${waitReason} (do not restart)`]);
    assert.equal(stalledAgents(fleet, tasks, undefined, now).size, 0);
  }
});

test('the breaker line of a limit-held agent shows the hold and reset time', t => {
  setAgentTimeZoneReader(() => 'America/Chicago');
  t.after(() => setAgentTimeZoneReader(null));
  const resetAt = Date.parse('2026-12-22T11:05:00Z');
  const { fleet } = state();
  Object.assign(fleet.agents[0], { engine: 'codex', hold: 'limit-wait', resetAt, breaker: 'steering' });
  assert.deepEqual(standupProblems(fleet, { tasks: [] }, undefined, resetAt - 1), ['worker: breaker steering, held at its codex usage limit until 2026-12-22 05:05 CST']);
});

test('the floor row of a limit-held agent shows the hold, not STALLED', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-held-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { fleet, tasks } = state();
  Object.assign(fleet.agents[0], { engine: 'codex', hold: 'limit-wait', holdLabel: 'limit wait', quotaBlocked: true, resetAt: Date.now() + 3_600_000 });
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify(fleet));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(tasks));
  const row = floorSummary({ hiveRoot: root }).summary.split('\n').find(line => line.includes('[worker]'));
  assert.match(row, /held at its codex usage limit until \d{4}-\d\d-\d\d \d\d:\d\d/);
  assert.doesNotMatch(row, /STALLED/);
  assert.match(whoLookup({ hiveRoot: root, agent: 'worker' }).line, /held at its codex usage limit until/);
});

test('configured stall threshold changes classification for todo as well as doing', () => {
  for (const status of ['doing', 'todo']) {
    const { fleet, tasks } = state(status, 20 * 60);
    assert.deepEqual(standupProblems(fleet, tasks, 30 * 60), []);
    assert.match(standupProblems(fleet, tasks, 10 * 60).join('\n'), /STALLED/);
  }
});

test('an unchanged floor still wakes Boss when a todo session becomes stalled', () => {
  const { fleet, tasks } = state('todo');
  const notes = [];
  const { standupTaskFingerprint } = loadTs('src/main/standupGate.ts');
  const sent = runOpsStandup({
    mark: () => ({ at: 1_000_000, tasks: standupTaskFingerprint(tasks) }),
    saveMark: () => {}, tasks: () => tasks, logTail: () => [], godId: 'chief',
    systemSenders: new Set(), send: note => notes.push(note), appendLog: () => {},
    now: () => 4_600_000, problems: () => standupProblems(fleet, tasks), ack: () => assert.fail('stalled agent cannot be quietly acknowledged')
  });
  assert.equal(sent, true);
  assert.match(notes.join('\n'), /STALLED/);
});
