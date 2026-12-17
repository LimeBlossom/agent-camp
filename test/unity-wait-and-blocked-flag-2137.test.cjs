'use strict';
// Unity itself is a scripted fake child (no fork); HiveManager and the broker's request files stay on a real temp dir because the card records they assert are the system under test.
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

/**
 * task-20261206215801-2137:
 * 1. A worker's own status "blocked" (or a waiting note) with a Unity request in flight
 *    records a Unity wait on the card, and the broker's finish resumes that card
 *    (status back to doing, worker woken) even if the wait was recorded after the
 *    request was queued.
 * 2. A card that is blocked with no derivable wait (no dependsOn, no open humanQA,
 *    no backlog, no Unity wait) is shown as "blocked, no wait" to the Boss in
 *    my-tasks.md and floorSummary, while a blocked card with dependsOn shows its wait.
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
const { UnityBroker, cardResumeRefusal } = loadTs('src/main/unityBroker.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');
const { floorSummary } = loadTs('src/main/campTools.ts');
const { computeWaitingOn, isCardBlocked } = loadTs('src/shared/waitingOn.ts');

const LINUX = { skip: process.platform !== 'linux' };

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function unityProject(dir) {
  fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  return dir;
}

async function setupHiveAndBroker(t, initialCards) {
  const home = tmp('md-2137-');
  t.after(() => rmTree(home));
  const ws = path.join(home, 'ws');
  const proj = unityProject(path.join(ws, 'Game'));

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', role: 'orchestrator', provider: 'claude', isGod: true, cwd: home });
  await hive.ensureAgent({ id: 'a1', name: 'Charmander', role: 'worker', provider: 'claude', cwd: ws });
  hive.writeTasks(initialCards);

  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '', { mode: 0o755 });

  const notes = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive.root(),
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => {
      notes.push({ id, subject, body });
      hive.send({ to: id, act: 'inform', subject, body, requires_reply: false }, 'unity-broker');
    },
    log: (e) => hive.appendLog(e),
    card: (id) => hive.cardRecord(id),
    activeCardsOf: (id) => hive.activeCardsOf(id),
    jobStarted: (agentId, cardId, reqId) => hive.markJobWaiting(cardId, agentId, `Unity request ${reqId} queued`),
    jobResult: (agentId, cardId, entry, move) => hive.recordJobResult({ agentId, cardId, entry, move }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    io: fakeBrokerIo({ onSpawn: (child) => setImmediate(() => child.emit('exit', 0, null)) }).io,
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} })
  }));

  const queueRequest = (name, body) => {
    const dir = path.join(hive.agentDir('a1'), 'unity-requests');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify({ project: proj, ...body }));
    return file;
  };

  return { home, hive, broker, notes, queueRequest };
}

test('request queued, then card blocked with status "blocked", then run finishes -> card todo with the result on it (card 2493)', LINUX, async (t) => {
  const { hive, broker, notes, queueRequest } = await setupHiveAndBroker(t, [
    { id: 'c1', title: 'Tap size', status: 'doing', assignee: 'a1', project: 'WWR', priority: 'high', dependsOn: [] }
  ]);

  const reqFile = queueRequest('fat-e0.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c1' });

  // Worker sends task-patch with status: "blocked" after queuing the request.
  const outbox = path.join(hive.agentDir('a1'), 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, 'block-c1.json'), JSON.stringify({
    to: 'harness',
    act: 'task-patch',
    body: { id: 'c1', status: 'blocked', notesAppend: 'BLOCKED: waiting on Unity broker run fat-e0' }
  }));
  hive.routeOnce();

  const cardAfterPatch = hive.cardRecord('c1');
  assert.ok(cardAfterPatch.unityBroker, 'task-patch with status blocked + in-flight Unity request records unityBroker wait');
  assert.equal(isCardBlocked(cardAfterPatch, hive.tasks().tasks), true, 'card is derived-blocked while waiting on Unity');

  // Broker runs and finishes the queued request.
  const out = await broker.handle('a1', reqFile);
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true, JSON.stringify(out.result));

  const cardAfterRun = hive.cardRecord('c1');
  assert.equal(cardAfterRun.status, 'todo', 'card 2493: the result moves the card to todo for a fresh session');
  assert.equal(cardAfterRun.unityBroker, undefined, 'unityBroker wait is cleared');
  assert.equal(isCardBlocked(cardAfterRun, hive.tasks().tasks), false);

  assert.equal(notes.filter((n) => n.id === 'a1').length, 0, 'no mail: the card carries the result');
  assert.equal(cardAfterRun.jobResults.length, 1);
});

test('request queued, then waitingOn unity patched (without status blocked), then run finishes -> card todo with the result on it (card 2493)', LINUX, async (t) => {
  const { hive, broker, notes, queueRequest } = await setupHiveAndBroker(t, [
    { id: 'c2', title: 'Clip verify', status: 'doing', assignee: 'a1', project: 'WWR', priority: 'high', dependsOn: [] }
  ]);

  const reqFile = queueRequest('r2.json', { executeMethod: 'Probe.Run', args: ['-quit'], cardId: 'c2' });

  const outbox = path.join(hive.agentDir('a1'), 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, 'wait-c2.json'), JSON.stringify({
    to: 'harness',
    act: 'task-patch',
    body: { id: 'c2', waitingOn: 'unity', notesAppend: 'waiting on Unity broker run r2' }
  }));
  hive.routeOnce();

  const cardAfterPatch = hive.cardRecord('c2');
  assert.ok(cardAfterPatch.unityBroker, 'waitingOn unity with in-flight Unity request records unityBroker wait');
  assert.equal(isCardBlocked(cardAfterPatch, hive.tasks().tasks), true);

  const out = await broker.handle('a1', reqFile);
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, true);

  const cardAfterRun = hive.cardRecord('c2');
  assert.equal(cardAfterRun.status, 'todo');
  assert.equal(cardAfterRun.unityBroker, undefined);
  assert.equal(notes.filter((n) => n.id === 'a1').length, 0, 'no mail: the card carries the result');
  assert.equal(cardAfterRun.jobResults.length, 1);
});

test('status "blocked" without an in-flight Unity request is still refused', () => {
  const res = planTaskMessage({
    sender: 'a1',
    isBoss: false,
    act: 'task-patch',
    body: { id: 'c1', status: 'blocked', notesAppend: 'BLOCKED: waiting on Unity' },
    tasks: [{ id: 'c1', status: 'doing', assignee: 'a1', dependsOn: [] }],
    now: '2026-12-06T22:00:00Z',
    unityInFlight: () => false
  });
  assert.equal(res.ok, false);
  assert.match(res.reason, /status "blocked" is derived from a wait/);
  assert.match(res.reason, /waitingOn/);
});

test('closingTime with in-flight Unity request records unityBroker without setting parkedFrom/parkedAt', () => {
  const card = { id: 'c1', status: 'doing', assignee: 'a1', dependsOn: [] };
  const res = planTaskMessage({
    sender: 'a1',
    isBoss: false,
    act: 'task-patch',
    body: { id: 'c1', status: 'blocked', notesAppend: 'BLOCKED: waiting on Unity' },
    tasks: [card],
    now: '2026-12-06T22:00:00Z',
    closingTime: true,
    unityInFlight: () => true
  });
  assert.equal(res.ok, true);
  assert.equal(res.patch.status, undefined);
  assert.deepEqual(res.patch.unityBroker, { at: '2026-12-06T22:00:00Z' });
  assert.equal(res.patch.parkedFrom, undefined);
  assert.equal(res.patch.parkedAt, undefined);
  assert.equal(cardResumeRefusal({ ...card, ...res.patch }, 'a1'), null);
});

test('Boss sender with unityInFlight does not record unityBroker or allow status blocked', () => {
  const noteRes = planTaskMessage({
    sender: 'god',
    isBoss: true,
    act: 'task-patch',
    body: { id: 'c1', notesAppend: 'waiting on Unity' },
    tasks: [{ id: 'c1', status: 'doing', assignee: 'a1', dependsOn: [] }],
    now: '2026-12-06T22:00:00Z',
    unityInFlight: () => true
  });
  assert.equal(noteRes.ok, true);
  assert.equal(noteRes.patch.unityBroker, undefined);

  const blockRes = planTaskMessage({
    sender: 'god',
    isBoss: true,
    act: 'task-patch',
    body: { id: 'c1', status: 'blocked' },
    tasks: [{ id: 'c1', status: 'doing', assignee: 'a1', dependsOn: [] }],
    now: '2026-12-06T22:00:00Z',
    unityInFlight: () => true
  });
  assert.equal(blockRes.ok, false);
  assert.match(blockRes.reason, /status must be one of/);
});

test('Boss my-tasks.md flags blocked card with no derivable wait as "blocked, no wait" and shows dependsOn on legacy blocked cards', () => {
  const tasks = [
    { id: 'dep-1', title: 'Dep', status: 'todo', assignee: 'a1', dependsOn: [] },
    { id: 'legacy-dep', title: 'Legacy dep', status: 'blocked', assignee: 'a1', dependsOn: ['dep-1'] },
    { id: 'has-qa', title: 'Has QA', status: 'blocked', assignee: 'a1', dependsOn: [], humanQA: [{ q: 'Which?', askedAt: '2026-12-06T10:00:00Z' }] },
    { id: 'no-wait', title: 'Stuck', status: 'blocked', assignee: 'a1', dependsOn: [] }
  ];
  assert.deepEqual(computeWaitingOn(tasks[3], tasks), []);

  const bossView = renderTaskView({ tasks, agentId: 'god', isBoss: true, tasksPath: '/hive/tasks.json' });
  const noWaitLine = bossView.split('\n').find((l) => l.includes('`no-wait`'));
  const legacyDepLine = bossView.split('\n').find((l) => l.includes('`legacy-dep`'));
  const hasQaLine = bossView.split('\n').find((l) => l.includes('`has-qa`'));

  assert.match(noWaitLine, /blocked, no wait/, 'blocked card with no wait is flagged to Boss');
  assert.match(legacyDepLine, /waiting on `dep-1`/, 'legacy blocked card with dependsOn shows its wait');
  assert.doesNotMatch(legacyDepLine, /blocked, no wait/);
  assert.doesNotMatch(hasQaLine, /blocked, no wait/);
});

test('floorSummary flags blocked card with no derivable wait as "blocked, no wait"', (t) => {
  const root = tmp('md-floor-2137-');
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ agents: [] }));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: {} }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({
    tasks: [
      { id: 'dep-1', title: 'Dep', status: 'todo', assignee: 'a1', dependsOn: [] },
      { id: 'with-dep', title: 'With dep', status: 'blocked', assignee: 'a1', dependsOn: ['dep-1'] },
      { id: 'no-wait', title: 'No wait', status: 'blocked', assignee: 'a1', dependsOn: [] }
    ]
  }));

  const res = floorSummary({ hiveRoot: root });
  assert.equal(res.ok, true);
  const noWaitLine = res.summary.split('\n').find((l) => l.includes('[no-wait]'));
  const withDepLine = res.summary.split('\n').find((l) => l.includes('[with-dep]'));
  assert.match(noWaitLine, /blocked, no wait/);
  assert.doesNotMatch(withDepLine, /blocked, no wait/);
});
