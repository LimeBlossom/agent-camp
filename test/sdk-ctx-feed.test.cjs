'use strict';

/** An SDK worker's context gauge is real: the runner reports each turn's prompt size and the model window, the
 *  scheduler keeps it per agent id, the snapshot carries it, and the strip card draws it (n/a only when unknown). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { parseWorkerEvent } = loadTs('src/main/agentSdkWorker.ts');
const { sdkStateSnapshot, sdkContextOf } = loadTs('src/shared/sdkAgentView.ts');

const ID = 'squirtle-mx8ikxoy';
const sched = () => new AgentSdkScheduler({
  enrolled: () => [ID], tasks: () => [], inbox: () => [], cwdOf: () => '/wt', prompt: () => '', wake: async () => ({}), pane: () => {}, log: () => {}
});

test('parseWorkerEvent reads a turn context and a context event, and drops malformed ones', () => {
  assert.deepEqual(parseWorkerEvent('WORKER_EVENT {"t":"turn","ctx":42000}'), { t: 'turn', ctx: 42000 });
  assert.deepEqual(parseWorkerEvent('WORKER_EVENT {"t":"turn"}'), { t: 'turn' });
  assert.deepEqual(parseWorkerEvent('WORKER_EVENT {"t":"context","tokens":5,"limit":200000}'), { t: 'context', tokens: 5, limit: 200000 });
  assert.equal(parseWorkerEvent('WORKER_EVENT {"t":"context","tokens":5,"limit":0}'), null);
});

test('the snapshot carries the context of the latest turn, kept after the wake ends', () => {
  const s = sched();
  s.noteEvent(ID, { t: 'turn', ctx: 100_000 });
  assert.deepEqual(sdkStateSnapshot([ID], s, 0).context[ID], { tokens: 100_000, limit: 200_000 });
  s.noteEvent(ID, { t: 'context', tokens: 120_000, limit: 1_000_000 });
  assert.deepEqual(sdkStateSnapshot([ID], s, 0).context[ID], { tokens: 120_000, limit: 1_000_000 });
  s.noteEvent(ID, { t: 'turn', ctx: 130_000 });
  assert.equal(sdkStateSnapshot([ID], s, 0).context[ID].limit, 1_000_000, 'a known window is kept');
});

test('a prompt past the assumed window widens it instead of overflowing the gauge', () => {
  const s = sched();
  s.noteEvent(ID, { t: 'turn', ctx: 250_000 });
  assert.equal(s.contextOf(ID).limit, 1_000_000);
});

test('sdkContextOf gives the 0..8 fill, and null when nothing reported', () => {
  const snap = { enrolled: [ID], wakes: {}, context: { [ID]: { tokens: 100_000, limit: 200_000 } } };
  assert.equal(sdkContextOf(ID, snap).progress, 4);
  assert.equal(sdkContextOf('other', snap), null);
  assert.equal(sdkContextOf(ID, { enrolled: [ID], wakes: {} }), null);
});

test('the runner emits per-turn context and the model window from the result', () => {
  const src = read('resources/agent-sdk-worker-runner.mjs');
  assert.match(src, /cache_read_input_tokens/);
  assert.match(src, /t: 'context'/);
  assert.match(src, /contextWindow/);
});

test('the strip card draws the SDK context and falls back to n/a only when unknown', () => {
  const src = read('src/renderer/src/components/AgentStrip.tsx');
  assert.match(src, /sdkContextOf\(/);
  assert.match(src, /contextTokens=\{sdkCtx\?\.tokens\}/);
  assert.match(src, /contextNa=\{sdk\.isSdk && !sdkCtx\}/);
});
