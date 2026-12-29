'use strict';

// camp-codex-inbox-ack-one-call step 3: a progress-only inform (the Unity broker's
// "request X is queued") lands in the inbox but wakes nobody; the terminal result
// (finished/failed) and requests still wake.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const nudge = () => loadTs('src/shared/hiveNudge.ts');
const { mailWakesAgent, dormantWakeReason } = loadTs('src/shared/dormantWake.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const queued = { id: 'q1', to: 'bulb-1', from: 'unity-broker', act: 'inform', subject: 'Unity request r3 is queued', progress: true };
const finished = { id: 'f1', to: 'bulb-1', from: 'unity-broker', act: 'inform', subject: '[unity] r3 finished' };
const request = { id: 'r1', to: 'bulb-1', from: 'boss', act: 'request', subject: 'do it' };

test('isProgressOnly marks a progress inform and nothing that asks for action', () => {
  const { isProgressOnly } = nudge();
  assert.equal(isProgressOnly(queued), true);
  assert.equal(isProgressOnly(finished), false);
  assert.equal(isProgressOnly({ ...request, progress: true }), false, 'a request is never progress-only');
});

test('liveWakeIds drops progress-only mail and keeps the rest in order', () => {
  const { liveWakeIds } = nudge();
  assert.deepEqual(liveWakeIds([queued, finished, request]), ['f1', 'r1']);
  assert.deepEqual(liveWakeIds([queued]), []);
});

test('a progress inform does not wake a dormant agent; the finished one does', () => {
  assert.equal(mailWakesAgent(queued), false);
  assert.equal(dormantWakeReason('bulb-1', [], [queued]), null);
  assert.deepEqual(dormantWakeReason('bulb-1', [], [queued, finished]), { taskIds: [], messageIds: ['f1'] });
});

test('hive.send keeps the progress flag on an inform', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'bulb-1', name: 'Bulb', provider: 'codex', cwd: home });
  hive.send({ to: 'bulb-1', act: 'inform', subject: 'Unity request r3 is queued', body: 'b', progress: true }, 'unity-broker');
  hive.send({ to: 'bulb-1', act: 'inform', subject: '[unity] r3 finished', body: 'b' }, 'unity-broker');
  const inbox = hive.inbox('bulb-1');
  assert.equal(inbox.length, 2);
  assert.deepEqual(nudge().liveWakeIds(inbox), [inbox.find((m) => m.subject.includes('finished')).id]);
});

const src = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('the broker sends its queued notice as progress and its result as a normal inform', () => {
  const broker = src('src/main/unityBroker.ts');
  const defer = broker.slice(broker.indexOf('private deferWithNotice('));
  assert.match(defer.slice(0, defer.indexOf('\n  }\n')), /\{ progress: true \}/, 'deferWithNotice passes { progress: true }');
  const index = indexSource();
  const wiring = index.slice(index.indexOf('unityBroker = new UnityBroker('));
  assert.match(wiring.slice(0, wiring.indexOf('log:')), /progress/, 'index.ts forwards the flag into hive.send');
});

test('both live wake paths skip progress-only mail', () => {
  const index = indexSource();
  const beat = index.slice(index.indexOf('function runWorkerWakeBeat('));
  assert.match(beat.slice(0, beat.indexOf('workerWake.decide(')), /inboxIds: liveWakeIds\(hive\.wakingInbox\(agentId\)\)/);
  const hook = src('src/renderer/src/hooks/useHive.ts');
  const fresh = hook.slice(hook.indexOf('const fresh = batch'));
  assert.match(fresh.slice(0, fresh.indexOf(';')), /isProgressOnly/, 'the renderer poll skips progress-only mail');
});
