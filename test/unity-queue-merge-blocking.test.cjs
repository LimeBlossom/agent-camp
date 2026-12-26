'use strict';
// A queued Unity request whose card blocks merges is offered a slot before older ordinary ones.
// One slot and Unity stand-ins that exit at once, so the order of the start rows is the order of the queue.

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeFs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');
const { fakeBrokerIo } = require('../test-support/fake-broker-io.cjs');
const { until } = require('../test-support/wait.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

const { UnityBroker } = loadTs('src/main/unityBroker.ts');
const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
const { longestWaitMinutes, UNITY_LONGEST_WAIT_MINUTES_DEFAULT } = loadTs('src/main/unityQueueOrder.ts');

const NOW = Date.parse('2026-12-23T13:25:00Z');
const linuxOnly = { skip: process.platform !== 'linux' };
const AGENTS = ['a1', 'a2', 'a3', 'a4'];

function harness(t, ledger, deps = {}) {
  const disk = installFakeDisk(t, NOW);
  const home = '/fake/md-unity-merge-first';
  const hive = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const fio = fakeBrokerIo({ onSpawn: (c) => { setImmediate(() => c.emit('exit', 0, null)); } });
  for (const a of AGENTS) disk.mkdirSync(path.join(hive, 'agents', a, 'unity-requests'), { recursive: true });
  const bwrap = path.join(home, 'bwrap');
  const editor = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  disk.mkdirSync(path.dirname(editor), { recursive: true });
  for (const f of [bwrap, editor]) disk.writeFileSync(f, '', { mode: 0o755 });
  const logs = [];
  const state = { ledger, slots: 1 };
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => hive,
    agent: (id) => (AGENTS.includes(id) ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: () => {},
    log: (e) => logs.push(e),
    io: fio.io,
    packageCacheSource: () => null,
    wrapUnityScope: (unit, gaming, file, args) => ({ file, args, scoped: false }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    startDisplay: async () => ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }),
    now: () => NOW,
    unityProcesses: () => [],
    agentCooldownSec: () => 0,
    maxConcurrent: () => state.slots,
    ledger: () => state.ledger,
    card: (id) => state.ledger.find((c) => c.id === id) ?? null,
    ...deps
  }));
  const files = [];
  const request = (agent, reqId, minutesOld, cardId) => {
    const project = path.join(ws, reqId);
    disk.mkdirSync(path.join(project, 'ProjectSettings'), { recursive: true });
    disk.writeFileSync(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
    const f = path.join(hive, 'agents', agent, 'unity-requests', `${reqId}.json`);
    disk.writeFileSync(f, JSON.stringify({ project, args: ['-quit'], ...(cardId ? { cardId } : {}) }));
    const at = NOW / 1000 - minutesOld * 60;
    disk.utimesSync(f, at, at);
    files.push(f);
  };
  /** Runs the queue dry and returns the request ids in the order they started. */
  const startOrder = async () => {
    await until(async () => { await broker.tick(); return broker.running.size === 0 && files.every((f) => !disk.existsSync(f)); });
    return logs.filter((e) => e.kind === 'unity-run-start').map((e) => e.reqId);
  };
  const promoted = () => logs.filter((e) => e.kind === 'unity-request-promoted');
  return { broker, state, request, startOrder, promoted };
}

const card = (id, assignee, extra = {}) => ({ id, assignee, status: 'doing', dependsOn: [], ...extra });
const RED = { redBaseline: { repo: '/wwr', target: 'master', failing: ['Core: A.B'] } };

test('a request whose card fixes a red baseline passes older ordinary ones, and the log says why', linuxOnly, async (t) => {
  const h = harness(t, [card('plain', 'a1'), card('red', 'a3', RED)]);
  h.request('a1', 'old', 60, 'plain');
  h.request('a2', 'mid', 40);
  h.request('a3', 'fix', 5, 'red');
  assert.deepEqual(await h.startOrder(), ['fix', 'old', 'mid']);
  assert.deepEqual(h.promoted(), [{ kind: 'unity-request-promoted', agentId: 'a3', reqId: 'fix', cardId: 'red', reason: 'its card fixes a red merge baseline', jumped: 2 }]);
});

test('a card another open card depends on, and one that fixes known red tests, pass too, oldest first', linuxOnly, async (t) => {
  const h = harness(t, [
    card('plain', 'a1'), card('dep', 'a2'), card('tests', 'a3', { knownRedTests: ['x.test.cjs: y'] }), card('declined', 'a4', { dependsOn: ['dep'] })
  ]);
  h.request('a1', 'old', 60, 'plain');
  h.request('a2', 'newer', 5, 'dep');
  h.request('a3', 'older', 20, 'tests');
  assert.deepEqual(await h.startOrder(), ['older', 'newer', 'old']);
});

test('a card the Boss marked as blocking a project\'s merges passes too, and not once it is done', linuxOnly, async (t) => {
  const h = harness(t, [card('marked', 'a3', { blocksMergesOf: 'PokeCamp' }), card('closed', 'a4', { blocksMergesOf: 'PokeCamp', status: 'done' })]);
  h.request('a1', 'old', 60);
  h.request('a4', 'closed-mark', 10, 'closed');
  h.request('a3', 'fix', 5, 'marked');
  assert.deepEqual(await h.startOrder(), ['fix', 'old', 'closed-mark']);
  assert.equal(h.promoted()[0].reason, 'its card is marked as blocking PokeCamp merges');
});

test('an ordinary request past the longest wait is not passed; one just under it still is', linuxOnly, async (t) => {
  const h = harness(t, [card('red', 'a3', RED)], { longestWaitMinutes: () => 30 });
  h.request('a1', 'overdue', 30);
  h.request('a2', 'waiting', 29);
  h.request('a3', 'fix', 5, 'red');
  assert.deepEqual(await h.startOrder(), ['overdue', 'fix', 'waiting']);
  assert.equal(h.promoted()[0].jumped, 1);
});

test('a card that stops blocking while its request waits loses its place', linuxOnly, async (t) => {
  const h = harness(t, [card('dep', 'a2'), card('red', 'a3', RED), card('waiter', 'a4', { dependsOn: ['dep'] })]);
  h.request('a1', 'old', 60);
  h.request('a2', 'was-blocking', 5, 'dep');
  h.request('a3', 'fix', 1, 'red');
  h.state.slots = 0;
  await h.broker.tick();
  h.state.ledger = h.state.ledger.map((c) => (c.id === 'waiter' ? { ...c, status: 'done' } : c));
  h.state.slots = 1;
  assert.deepEqual(await h.startOrder(), ['fix', 'old', 'was-blocking']);
});

test('a request with no cardId, or naming a blocking card its agent does not hold, is ordinary', linuxOnly, async (t) => {
  const h = harness(t, [card('red', 'a3', RED)]);
  h.request('a1', 'old', 60);
  h.request('a2', 'borrowed', 50, 'red');
  h.request('a3', 'unnamed', 40);
  h.request('a3', 'fix', 5, 'red');
  assert.deepEqual(await h.startOrder(), ['fix', 'old', 'borrowed', 'unnamed']);
});

test('an unreadable ledger leaves the queue oldest first', linuxOnly, async (t) => {
  const h = harness(t, [card('red', 'a3', RED)], { ledger: () => null });
  h.request('a3', 'fix', 5, 'red');
  h.request('a1', 'old', 60);
  assert.deepEqual(await h.startOrder(), ['old', 'fix']);
});

test('unityLongestWaitMinutes reaches the broker, 0 is kept, and a bad value takes the default', () => {
  assert.equal(unityBrokerConfigDeps(() => ({ unityLongestWaitMinutes: 90 })).longestWaitMinutes(), 90);
  assert.equal(longestWaitMinutes(0), 0);
  for (const bad of [undefined, null, -1, NaN, Infinity, '30']) assert.equal(longestWaitMinutes(bad), UNITY_LONGEST_WAIT_MINUTES_DEFAULT, String(bad));
});

test('the app hands the broker its ledger', () => {
  const src = nodeFs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainBrokers.ts'), 'utf8');
  assert.match(src, /new UnityBroker\(\{[\s\S]*?ledger: \(\) => hive\.readLedger\(\)[\s\S]*?unityBrokerConfigDeps\(readConfig\)/);
});
