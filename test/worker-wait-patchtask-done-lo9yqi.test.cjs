'use strict';

// Card lo9yqi: a harness-internal patchTask done close drops the card's worker park.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function floor(t, tasks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wait-done-lo9yqi-'));
  t.after(() => rmTree(dir));
  const hiveDir = path.join(dir, 'hive');
  fs.mkdirSync(hiveDir, { recursive: true });
  const tasksPath = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(tasksPath, JSON.stringify({ tasks }));
  return { mgr: new HiveManager(() => dir), read: (id) => JSON.parse(fs.readFileSync(tasksPath, 'utf8')).tasks.find((c) => c.id === id) };
}

test('patchTask done close clears workerWait', (t) => {
  const { mgr, read } = floor(t, [{ id: 'a', status: 'todo', assignee: 'w', workerWait: { kind: 'card', id: 'b' } }, { id: 'b', status: 'todo' }]);
  assert.equal(mgr.patchTask('a', { status: 'done', merge: false }), true);
  assert.equal(read('a').status, 'done');
  assert.equal('workerWait' in read('a'), false);
});

test('patchTask without a done close keeps workerWait', (t) => {
  const { mgr, read } = floor(t, [{ id: 'a', status: 'todo', assignee: 'w', workerWait: { kind: 'card', id: 'b' } }, { id: 'b', status: 'todo' }]);
  assert.equal(mgr.patchTask('a', { notes: 'x' }), true);
  assert.deepEqual(read('a').workerWait, { kind: 'card', id: 'b' });
});
