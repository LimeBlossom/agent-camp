'use strict';
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');

/**
 * Card 564: a Camp restart must not release a card whose Unity run is still in flight. The restart park is kept
 * while a .running request names the card (runHeld), and the run's result, on any finish path, lands on the card:
 * jobResults entry, park cleared, assignee restored from releasedBy, in one move. A park a run cannot settle
 * (the card cannot take the result) is cleared by finish() only when the park belongs to that run's agent.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { UnityBroker } = loadTs('src/main/unityBroker.ts');
const { releaseWorkerWaitsPlan } = loadTs('src/shared/waitingOn.ts');

const NOW = '2026-12-20T21:24:00.000Z';

// Not written yet when these tests went red: load on use so each test fails on its own.
const jobRunner = () => loadTs('src/main/jobRunner.ts');
const REQUEST_JOB_TOOL = 'request_job';
const countWaitCalls = (...a) => require('../scripts/job-wait-report.cjs').countWaitCalls(...a);

const LINUX = { skip: process.platform !== 'linux' };
const BASE = { dependsOn: [], createdAt: '2026-12-09T00:00:00Z', project: 'PokeCamp' };

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

/** A real hive with worker a1 live on card c1, and a Unity broker wired to it the way index.ts wires it. */
async function floor(t, { cards, unityScript, onRun } = {}) {
  const home = tmp('md-long-jobs-');
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'a1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => ['a1']);
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId) => { fresh.push([agentId, cardId]); });
  hive.writeTasks(cards ?? [{ id: 'c1', title: 'Card', assignee: 'a1', status: 'doing', ...BASE }]);
  const root = path.join(home, 'hive');
  const ws = path.join(home, 'ws');
  const proj = path.join(ws, 'Game');
  fs.mkdirSync(path.join(proj, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.11f1\n');
  const bwrap = path.join(home, 'bwrap');
  fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const bin = path.join(home, 'Editor', '6000.3.11f1', 'Editor', 'Unity');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, unityScript ?? '#!/bin/sh\necho "fake unity" > "$6"\nexit 0\n', { mode: 0o755 });
  const queue = path.join(root, 'agents', 'a1', 'unity-requests');
  fs.mkdirSync(queue, { recursive: true });
  const waitingDuringRun = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => root,
    agent: (id) => (id === 'a1' ? { unity: true, cwd: ws, extraDirs: [] } : null),
    notify: (id, subject, body) => hive.send({ to: id, act: 'inform', subject, body, requires_reply: false }, 'unity-broker'),
    log: (e) => hive.appendLog(e),
    card: (id) => hive.cardRecord(id),
    activeCardsOf: (id) => hive.activeCardsOf(id),
    jobStarted: (agentId, cardId, reqId) => {
      const ok = hive.markJobWaiting(cardId, agentId, `Unity request ${reqId} queued`);
      waitingDuringRun.push(Boolean(hive.cardRecord(cardId)?.unityBroker));
      return ok;
    },
    jobResult: (agentId, cardId, entry, move) => hive.recordJobResult({ agentId, cardId, entry, move }),
    editorRoot: () => path.join(home, 'Editor'),
    bwrapPath: bwrap,
    home: path.join(home, 'userhome'),
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => { if (onRun) onRun(hive); return ({ display: 42, socket: '/nonexistent/X42', stop: async () => {} }); }
  }));
  const request = (name, body) => {
    const f = path.join(queue, name);
    fs.writeFileSync(f, JSON.stringify({ project: proj, executeMethod: 'Probe.Run', args: ['-quit'], ...body }));
    return f;
  };
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const workerMail = () => hive.inbox('a1');
  return { hive, home, root, broker, request, card, fresh, workerMail, waitingDuringRun, queue };
}

/** What a worker's restart park leaves on a card: assignee cleared, releasedBy keeps the worker. */
const parked = (id, by, extra = {}) => ({ id, title: 'Card ' + id, status: 'todo', assignee: '', releasedBy: by, assignment: 'pool', workerWait: { kind: 'restart', why: 'webgl build' }, ...BASE, ...extra });
const ENTRY = (id, ok = true) => ({ id, kind: 'unity', ok, summary: 'Unity request ' + id + (ok ? ' finished' : ' failed'), logPath: '/l', resultPath: '/r', durationSec: 1, at: NOW });

// --- A/H: the release plan ---

test('plan keeps the held card, releases other restart cards', () => {
  const ledger = [parked('held', 'a1'), parked('free', 'a1')];
  const plan = releaseWorkerWaitsPlan(ledger, { now: NOW, appStart: true, runHeld: new Set(['held']) });
  assert.deepEqual(plan.map((p) => p.id), ['free']);
});

test('restart with no run still releases with the same note', () => {
  const plan = releaseWorkerWaitsPlan([parked('free', 'a1')], { now: NOW, appStart: true });
  assert.deepEqual(plan.map((p) => p.id), ['free']);
  assert.match(plan[0].note, /park released: Camp restarted/);
});

test('A: a non-restart park is not touched by runHeld, and a held id of another kind still follows its own rule', () => {
  const ledger = [parked('d', 'a1', { workerWait: { kind: 'date', until: '2026-12-01T00:00:00Z' } })];
  assert.deepEqual(releaseWorkerWaitsPlan(ledger, { now: NOW, runHeld: new Set(['d']) }).map((p) => p.id), ['d']);
});

// --- real hive: releaseWorkerWaits and recordJobResult on a restart-parked card ---

test('A: hive.releaseWorkerWaits(appStart, runHeld) keeps the held park, assignee and releasedBy untouched, no note', async (t) => {
  const f = await floor(t, { cards: [parked('c1', 'a1'), parked('c2', 'a1')] });
  const released = f.hive.releaseWorkerWaits({ now: NOW, appStart: true, runHeld: new Set(['c1']) });
  assert.deepEqual(released, ['c2']);
  const c1 = f.card('c1');
  assert.deepEqual(c1.workerWait, { kind: 'restart', why: 'webgl build' });
  assert.equal(c1.assignee, '');
  assert.equal(c1.releasedBy, 'a1');
  assert.equal(c1.notes ?? '', '');
  // A second restart while the run is still in flight keeps it again, and adds no note.
  assert.deepEqual(f.hive.releaseWorkerWaits({ now: NOW, appStart: true, runHeld: new Set(['c1']) }), []);
  assert.equal(f.card('c1').notes ?? '', '');
});

test('B: recordJobResult on a restart-parked card records the result, clears the park, restores the assignee, in one move', async (t) => {
  const f = await floor(t, { cards: [parked('c1', 'a1')] });
  assert.equal(f.hive.recordJobResult({ agentId: 'a1', cardId: 'c1', entry: ENTRY('r1'), move: true }), 'moved');
  const c = f.card('c1');
  assert.equal(c.jobResults.length, 1);
  assert.equal(c.workerWait, undefined, 'the park ends with the run');
  assert.equal(c.assignee, 'a1', 'the worker holds the card again');
  assert.equal(c.releasedBy, undefined);
  assert.equal(c.status, 'todo');
});

test('B: another agent cannot land a result on a restart park it does not own', async (t) => {
  const f = await floor(t, { cards: [parked('c1', 'a1')] });
  assert.equal(f.hive.recordJobResult({ agentId: 'someone-else', cardId: 'c1', entry: ENTRY('r1'), move: true }), 'not-applied');
  assert.deepEqual(f.card('c1').workerWait, { kind: 'restart', why: 'webgl build' });
});

// --- B/C/F through the broker finish path ---

test('B: a run whose card was restart-parked while it ran lands its result on the card; no mail', LINUX, async (t) => {
  const f = await floor(t, { onRun: (hive) => hive.writeTasks([parked('c1', 'a1')]) });
  const out = await f.broker.handle('a1', f.request('r1.json', { cardId: 'c1' }));
  assert.equal(out.result.ok, true);
  const c = f.card('c1');
  assert.equal(c.jobResults?.length, 1, 'jobResult recorded on the card');
  assert.equal(c.workerWait, undefined);
  assert.equal(c.assignee, 'a1');
  assert.equal(c.releasedBy, undefined);
  assert.equal(f.workerMail().filter((m) => /\[unity\]/.test(m.subject ?? '')).length, 0, 'the card carries the result');
});

test('C: a failed run lands a failed jobResult and clears the park', LINUX, async (t) => {
  const f = await floor(t, { unityScript: '#!/bin/sh\nexit 3\n', onRun: (hive) => hive.writeTasks([parked('c1', 'a1')]) });
  const out = await f.broker.handle('a1', f.request('r1.json', { cardId: 'c1' }));
  assert.equal(out.result.ok, false);
  const c = f.card('c1');
  assert.equal(c.jobResults?.[0]?.ok, false);
  assert.equal(c.workerWait, undefined);
  assert.equal(c.assignee, 'a1');
});

test('refused record, owned: workerwait cleared, assignee restored to the worker, releasedby cleared, mail sent', LINUX, async (t) => {
  const f = await floor(t, { onRun: (hive) => hive.writeTasks([parked('c1', 'a1', { status: 'blocked', backloggedAt: '2026-12-20T00:00:00Z' })]) });
  await f.broker.handle('a1', f.request('r1.json', { cardId: 'c1' }));
  const c = f.card('c1');
  assert.equal(c.workerWait, undefined, 'a park never outlives its run');
  assert.equal(c.assignee, 'a1', 'assignee restored like a release');
  assert.equal(c.releasedBy, undefined, 'releasedBy cleared like a release');
  assert.match(String(c.notes), /park released: its Unity run ended and the card could not take the result/);
  assert.ok(f.workerMail().some((m) => /\[unity\]/.test(m.subject ?? '')), 'the worker still gets the mail');
});

test("other-owner park survives: b's workerwait, releasedby = b and assignee '' kept; b's run still held", LINUX, async (t) => {
  const f = await floor(t, { onRun: (hive) => hive.writeTasks([parked('c1', 'a2', { status: 'todo' })]) });
  await f.broker.handle('a1', f.request('r1.json', { cardId: 'c1' }));
  const c = f.card('c1');
  assert.deepEqual(c.workerWait, { kind: 'restart', why: 'webgl build' }, "a2's park survives a1's run ending");
  assert.equal(c.releasedBy, 'a2');
  assert.equal(c.assignee, '');
});

test('restart without run releases with the same note (existing test): a park no run names is untouched by another run', LINUX, async (t) => {
  const f = await floor(t, { cards: [{ id: 'c1', title: 'Card', assignee: 'a1', status: 'doing', ...BASE }, parked('c9', 'a1')] });
  await f.broker.handle('a1', f.request('r1.json', { cardId: 'c1' }));
  assert.deepEqual(f.card('c9').workerWait, { kind: 'restart', why: 'webgl build' });
});
