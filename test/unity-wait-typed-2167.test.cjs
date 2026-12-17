'use strict';
// Unity itself is a scripted fake child (no fork); HiveManager and the broker's request files stay on a real temp dir because the card records they assert are the system under test.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

/**
 * task-20261207015114-2167 (review of 2137): a Unity wait is declared by a typed
 * waitingOn: "unity" on the patch, never read from note text; a finished run resumes
 * only a card with a recorded wait; worker views show a blocked card's unmet dependsOn.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { UnityBroker } = loadTs('src/main/unityBroker.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');

const LINUX = { skip: process.platform !== 'linux' };
const NOW = '2026-12-07T10:00:00Z';

function plan(body, o = {}) {
  return planTaskMessage({
    sender: 'a1', isBoss: false, act: 'task-patch', body,
    tasks: o.tasks ?? [{ id: 'c1', status: 'doing', assignee: 'a1', dependsOn: [] }],
    now: NOW, unityInFlight: () => o.inFlight ?? true
  });
}

test('a note that mentions blocked and Unity records no wait', () => {
  for (const notesAppend of ['was blocked by Unity license earlier, continuing', 'waiting on Unity broker run r1']) {
    const res = plan({ id: 'c1', notesAppend });
    assert.equal(res.ok, true);
    assert.equal(res.patch.unityBroker, undefined, notesAppend);
  }
});

test('waitingOn "unity" with a run in flight records the wait and stays out of the card', () => {
  const res = plan({ id: 'c1', waitingOn: 'unity', notesAppend: 'run r1 queued' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.patch.unityBroker, { at: NOW });
  assert.equal(res.patch.waitingOn, undefined);
  assert.equal(res.patch.status, undefined);
});

test('waitingOn "unity" without a run in flight, another value, or from the Boss is refused', () => {
  assert.equal(plan({ id: 'c1', waitingOn: 'unity' }, { inFlight: false }).ok, false);
  assert.equal(plan({ id: 'c1', waitingOn: 'lime' }).ok, false);
  const boss = planTaskMessage({ sender: 'god', isBoss: true, act: 'task-patch', body: { id: 'c1', waitingOn: 'unity' },
    tasks: [{ id: 'c1', status: 'doing', assignee: 'a1', dependsOn: [] }], now: NOW, unityInFlight: () => true });
  assert.equal(boss.ok, false);
});

test('waitingOn "unity" with a status other than blocked is refused with a reason', () => {
  for (const status of ['doing', 'todo']) {
    const res = plan({ id: 'c1', waitingOn: 'unity', status });
    assert.equal(res.ok, false, status);
    assert.match(res.reason, /waitingOn "unity"/);
  }
  assert.equal(plan({ id: 'c1', waitingOn: 'unity', status: 'blocked' }).ok, true);
});

async function setup(t, cards) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-2167-')));
  t.after(() => rmTree(home));
  const ws = path.join(home, 'ws');
  const proj = path.join(ws, 'Game');
  fs.mkdirSync(path.join(proj, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', role: 'orchestrator', provider: 'claude', isGod: true, cwd: home });
  await hive.ensureAgent({ id: 'a1', name: 'Charmander', role: 'worker', provider: 'claude', cwd: ws });
  hive.writeTasks(cards);
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '', { mode: 0o755 });
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive.root(),
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: () => {}, log: (e) => hive.appendLog(e),
    card: (id) => hive.cardRecord(id), activeCardsOf: (id) => hive.activeCardsOf(id),
    jobStarted: (agentId, cardId, reqId) => hive.markJobWaiting(cardId, agentId, `Unity request ${reqId} queued`),
    jobResult: (agentId, cardId, entry, move) => hive.recordJobResult({ agentId, cardId, entry, move }),
    editorRoot: () => path.join(home, 'Editor'), bwrapPath: bwrap, home: path.join(home, 'userhome'),
    killGraceSec: 1, agentCooldownSec: () => 0, unityProcesses: () => [],
    io: fakeBrokerIo({ onSpawn: (child) => setImmediate(() => child.emit('exit', 0, null)) }).io,
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} })
  }));
  const queue = (name, body) => {
    const dir = path.join(hive.agentDir('a1'), 'unity-requests');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name);
    fs.writeFileSync(f, JSON.stringify({ project: proj, ...body }));
    return f;
  };
  return { hive, broker, queue };
}

test('a finished run does not resume a blocked card with no recorded Unity wait, even if its note says unity', LINUX, async (t) => {
  const { hive, broker, queue } = await setup(t, [
    { id: 'dep', title: 'Dep', status: 'todo', assignee: 'a1', dependsOn: [] },
    { id: 'c1', title: 'Held', status: 'blocked', assignee: 'a1', project: 'WWR', dependsOn: ['dep'], notes: 'BLOCKED: run the unity checks after dep lands' }
  ]);
  const out = await broker.handle('a1', queue('r1.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' }));
  assert.equal(out.status, 'done');
  assert.equal(hive.cardRecord('c1').status, 'blocked');
});

test('a worker view shows the unmet dependsOn of a blocked card and never "no wait"', () => {
  const tasks = [
    { id: 'dep-1', title: 'Dep', status: 'todo', assignee: 'a1', dependsOn: [] },
    { id: 'held', title: 'Held', status: 'blocked', assignee: 'a1', dependsOn: ['dep-1'] },
    { id: 'stuck', title: 'Stuck', status: 'blocked', assignee: 'a1', dependsOn: [] }
  ];
  const view = renderTaskView({ tasks, agentId: 'a1', isBoss: false, tasksPath: '/hive/tasks.json' });
  const held = view.split('\n').find((l) => l.includes('`held`'));
  const stuck = view.split('\n').find((l) => l.includes('`stuck`'));
  assert.match(held, /waiting on `dep-1`/);
  assert.doesNotMatch(held, /no wait/);
  assert.doesNotMatch(stuck, /no wait/);
});

test('another worker view and a done dependency show no waiting', () => {
  const tasks = [
    { id: 'dep-1', title: 'Dep', status: 'done', assignee: 'a1', dependsOn: [] },
    { id: 'held', title: 'Held', status: 'blocked', assignee: 'a1', dependsOn: ['dep-1'] },
    { id: 'theirs', title: 'Theirs', status: 'blocked', assignee: 'a2', dependsOn: ['x'] }
  ];
  const view = renderTaskView({ tasks, agentId: 'a1', isBoss: false, tasksPath: '/hive/tasks.json' });
  assert.doesNotMatch(view.split('\n').find((l) => l.includes('`held`')) ?? '', /waiting on `dep-1`/);
  assert.doesNotMatch(view, /theirs/);
});

test('a legacy blocked card (Unity note, no recorded wait) with a run queued at startup is migrated and resumes', LINUX, async (t) => {
  const { hive, broker, queue } = await setup(t, [
    { id: 'c1', title: 'Legacy', status: 'blocked', assignee: 'a1', project: 'WWR', dependsOn: [], notes: 'BLOCKED: waiting on Unity run r1' },
    { id: 'c2', title: 'Other', status: 'blocked', assignee: 'a1', project: 'WWR', dependsOn: [], notes: 'BLOCKED: waiting on Lime' }
  ]);
  broker.deps.recordUnityWait = (id) => hive.recordUnityWait(id);
  const req = queue('r1.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' });
  broker.noticeStillBlocked();
  assert.ok(hive.cardRecord('c1').unityBroker);
  assert.equal(hive.cardRecord('c2').unityBroker, undefined);
  const out = await broker.handle('a1', req);
  assert.equal(out.status, 'done');
  assert.equal(hive.cardRecord('c1').status, 'todo', 'the result moves the migrated card to todo for a fresh session (card 2493)');
  assert.equal(hive.cardRecord('c2').status, 'blocked');
});
