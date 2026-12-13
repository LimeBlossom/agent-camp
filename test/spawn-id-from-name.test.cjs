'use strict';

/** A spawned worker's id is the request's "name", not its file name (card camp-spawn-id-from-name). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { spawnWorkerId } = loadTs('src/shared/spawnedWorkers.ts');

const none = () => false;

test('file x.json with name worker-y spawns worker-y', () => {
  const r = spawnWorkerId({ name: 'worker-y' }, 'x', none);
  assert.deepEqual(r, { ok: true, workerId: 'worker-y', reqId: 'y' });
});

test('the id is the name even when the file name carries a suffix', () => {
  const r = spawnWorkerId({ name: 'worker-wwr-scrap-icon-3' }, 'wwr-scrap-icon-3b', none);
  assert.equal(r.workerId, 'worker-wwr-scrap-icon-3');
});

test('a name without the worker- prefix gets it; no name falls back to the file name', () => {
  assert.equal(spawnWorkerId({ name: 'icon-fix' }, 'x', none).workerId, 'worker-icon-fix');
  assert.equal(spawnWorkerId({}, 'x', none).workerId, 'worker-x');
});

test('a name already live is refused, saying so', () => {
  const r = spawnWorkerId({ name: 'worker-y' }, 'x', (id) => id === 'worker-y');
  assert.equal(r.ok, false);
  assert.match(r.reason, /worker-y/);
  assert.match(r.reason, /already/);
});

test('the spawn path uses it and the spawn notice states the id', () => {
  const src = indexSource();
  assert.match(src, /spawnWorkerId\(raw, /);
  assert.match(src, /\[worker spawned\][^\n]*\$\{workerId\}/);
});
