'use strict';

// Card 2113: a card cannot be assigned to a switched-off agent (the refusal names the pool), the
// Boss prompt roster marks it OFF, and a started code card can go back to the pool.
const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { agentSwitchedOff } = loadTs('src/shared/agentOff.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-06T18:00:00Z';
const card = (extra = {}) => ({
  id: 'c1', title: 'c1', status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW,
  project: 'PokeCamp', ...HARM, kind: 'code', assignment: 'manual', assignee: 'ada', ...extra
});
const plan = (act, body, tasks, extra = {}) => planTaskMessage({
  act, body, tasks, sender: 'god', isBoss: true, now: NOW, bossId: 'god',
  knownAgentIds: new Set(['god', 'ada', 'squirtle']), agentOff: (id) => id === 'squirtle',
  poolOwnerSettled: () => true, headOnBranch: () => 'a'.repeat(40), ...extra
});

test('task-patch to a switched-off assignee is refused and names the pool', () => {
  const r = plan('task-patch', { id: 'c1', assignee: 'squirtle' }, [card()]);
  assert.equal(r.ok, false);
  assert.match(r.reason, /squirtle/);
  assert.match(r.reason, /switched off/);
  assert.match(r.reason, /pool/);
});

test('task-create with a switched-off assignee is refused and names the pool', () => {
  const r = plan('task-create', { title: 't', project: 'PokeCamp', ...HARM, kind: 'code', assignee: 'squirtle', assignment: 'manual' }, []);
  assert.equal(r.ok, false);
  assert.match(r.reason, /switched off/);
  assert.match(r.reason, /pool/);
});

test('a running assignee is still accepted, and so is the pool', () => {
  assert.equal(plan('task-patch', { id: 'c1', assignee: 'god' }, [card()]).ok, true);
  assert.equal(plan('task-patch', { id: 'c1', assignment: 'pool', status: 'todo' }, [card()]).ok, true);
});

test('a card already on a switched-off owner can still be patched without naming the owner', () => {
  assert.equal(plan('task-patch', { id: 'c1', notesAppend: 'x' }, [card({ assignee: 'squirtle' })]).ok, true);
});

test('agentSwitchedOff: archived, unregistered, SDK with a refused wake, and no launchable engine are off', () => {
  const base = { registered: true, archived: false, sdkEnrolled: false, sdkWakeRefused: false, hasSession: true };
  assert.equal(agentSwitchedOff(base), false);
  assert.equal(agentSwitchedOff({ ...base, registered: false }), true);
  assert.equal(agentSwitchedOff({ ...base, archived: true }), true);
  assert.equal(agentSwitchedOff({ ...base, hasSession: false }), true);
  assert.equal(agentSwitchedOff({ ...base, sdkEnrolled: true, hasSession: false }), false);
  assert.equal(agentSwitchedOff({ ...base, sdkEnrolled: true, sdkWakeRefused: true }), true);
});

const started = { startedAt: '2026-12-06T10:00:00Z', sendBacks: 1, testsReady: { branch: 'b', worktree: '/w', head: 'a'.repeat(40) } };

test('a started manual code card moves to the pool with assignment pool, keeping its branch pointer', () => {
  const r = plan('task-patch', { id: 'c1', assignment: 'pool' }, [card({ assignee: 'squirtle', ...started })]);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.patch.assignee, '');
  assert.equal(r.patch.assignment, 'pool');
  assert.ok(!('testsReady' in r.patch), 'the pointer to the existing branch stays on the card');
});

test('the Boss releases a started pool code card even while its owner is unsettled', () => {
  const r = plan('task-patch', { id: 'c1', assignment: 'pool' }, [card({ assignment: 'pool', assignee: 'ada', ...started })], { poolOwnerSettled: () => 'the owner has a live session' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.patch.assignee, '');
});

test('a doing code card is still refused', () => {
  const r = plan('task-patch', { id: 'c1', assignment: 'pool' }, [card({ status: 'doing', ...started })]);
  assert.equal(r.ok, false);
});

test('a started non-code card still cannot be released', () => {
  const r = plan('task-patch', { id: 'c1', assignment: 'pool' }, [card({ kind: 'art', assignee: 'ada', ...started })]);
  assert.equal(r.ok, false);
});

test('the Boss roster marks a switched-off agent OFF', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-off-roster-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.writeFleetSnapshot({ ts: Date.now() - 4000, agents: [
    { id: 'god-1', name: 'Boss', role: 'orchestrator', isGod: true, lastActiveSecAgo: 3 },
    { id: 'sq-1', name: 'Squirtle', role: 'agent', dormant: true, off: true },
    { id: 'ada-1', name: 'Ada', role: 'agent', dormant: true }
  ] });
  const line = hive.rosterContext();
  assert.match(line, /sq-1[^;]*OFF/);
  assert.doesNotMatch(line, /ada-1[^;]*OFF/);
});
