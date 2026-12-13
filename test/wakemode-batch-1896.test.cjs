'use strict';

// Card task-20261205143742-1896: the renderer read the wake mode once per live agent per tick (100-170ms of main-thread
// work each). A tick now makes one batched read, and the batch calls the mode reader once per distinct id.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { wakeModeBatch, WAKE_MODE_BATCH_MAX } = loadTs('src/main/wakeModeBatch.ts');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('a batch returns one mode per id and reads each distinct id once', () => {
  let calls = 0;
  const modes = { a: 'normal', b: 'closing', c: 'skip' };
  const out = wakeModeBatch(['a', 'b', 'c', 'a', 'b'], (id) => { calls++; return modes[id]; });
  assert.deepEqual(out, { a: 'normal', b: 'closing', c: 'skip' });
  assert.equal(calls, 3, 'each distinct id is read once');
});

test('a bad request answers nothing and reads nothing', () => {
  let calls = 0;
  const reader = () => { calls++; return 'normal'; };
  assert.deepEqual(wakeModeBatch(undefined, reader), {});
  assert.deepEqual(wakeModeBatch('a', reader), {});
  assert.deepEqual(wakeModeBatch([42, '', null], reader), {});
  assert.equal(calls, 0);
});

test('a batch is capped, so one request cannot hold the main thread for every id it names', () => {
  const ids = Array.from({ length: WAKE_MODE_BATCH_MAX + 50 }, (_, i) => `agent-${i}`);
  assert.equal(Object.keys(wakeModeBatch(ids, () => 'normal')).length, WAKE_MODE_BATCH_MAX);
});

test('the renderer reads wake modes through one batch per tick, not one call per agent', () => {
  const src = read('src/renderer/src/hooks/useHive.ts');
  assert.match(src, /hiveWakeModes\(/, 'the nudge tick and the dormant wake use the batch');
  // The nudge tick and the dormant loop must not call the single read per agent.
  const nudge = src.slice(src.indexOf('const iv = setInterval(async () => {'), src.indexOf('const iv = setInterval(async () => {') + 1500);
  assert.doesNotMatch(nudge.split('\n').filter((l) => /for \(const a of agents\)/.test(l) || /hiveWakeMode\(a\.id\)/.test(l)).join('\n').replace(/hiveWakeModes/g, ''), /hiveWakeMode\(a\.id\)/);
  assert.doesNotMatch(src, /for \(const a of dormant\) \{[\s\S]{0,300}hiveWakeMode\(a\.id\)/, 'the dormant loop does not read the mode per agent');
});

test('main registers the batch and the preload exposes it', () => {
  const index = indexSource();
  assert.match(index, /ipcMain\.handle\('hive:wakeModes', \(_evt, ids: unknown\) => wakeModeBatch\(ids, \(id\) => wakeModeFor\(id\)\)\)/);
  assert.match(read('src/preload/index.ts'), /hiveWakeModes: \(ids: string\[\]\): Promise<Record<string, 'normal' \| 'closing' \| 'skip'>> => ipcRenderer\.invoke\('hive:wakeModes', ids\)/);
});
