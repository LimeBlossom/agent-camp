'use strict';

// The hive:patchTask IPC handler (card task-20261211085441-lo73y6): Lime's card edits from
// the kanban run through patchTaskFromUi, so these tests drive the handler itself rather
// than matching index.ts source text.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { readPriority, priorityError, TASK_PRIORITIES } = loadTs('src/shared/taskPriority.ts');
const { patchTaskFromUi } = loadTs('src/main/hivePatchTaskIpc.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

test('readPriority keeps every known word, trimmed and lowercased', () => {
  for (const p of TASK_PRIORITIES) {
    assert.equal(readPriority(p), p);
    assert.equal(readPriority(` ${p.toUpperCase()} `), p);
  }
});

test('readPriority refuses an unknown word, a number and a non-string', () => {
  for (const bad of ['urgent', '', 7, 0, null, {}, ['high'], true]) assert.equal(readPriority(bad), null);
});

test('priorityError names the allowed words', () => {
  for (const p of TASK_PRIORITIES) assert.match(priorityError(), new RegExp(p));
});

function fakeHive({ enabled = true, result = true } = {}) {
  const calls = [];
  return {
    calls,
    enabled: () => enabled,
    patchTask: (id, patch, opts) => { calls.push({ id, patch, opts }); return result; },
  };
}

test('a UI edit writes as Lime and returns what the hive returned', () => {
  for (const result of [true, false]) {
    const hive = fakeHive({ result });
    assert.deepEqual(patchTaskFromUi(hive, 'c', { status: 'blocked' }), { ok: result });
    assert.deepEqual(hive.calls, [{ id: 'c', patch: { status: 'blocked' }, opts: { actor: 'lime' } }]);
  }
});

test('a malformed id or patch is refused before the hive is touched', () => {
  for (const [id, patch] of [[undefined, {}], ['', {}], [7, {}], ['c', null], ['c', undefined], ['c', 'high'], ['c', ['x']]]) {
    const hive = fakeHive();
    assert.deepEqual(patchTaskFromUi(hive, id, patch), { ok: false, error: 'invalid task patch' });
    assert.deepEqual(hive.calls, []);
  }
});

test('a disabled hive refuses without writing', () => {
  const hive = fakeHive({ enabled: false });
  assert.deepEqual(patchTaskFromUi(hive, 'c', { status: 'todo' }), { ok: false, error: 'hive disabled (no harnessHome)' });
  assert.deepEqual(hive.calls, []);
});

test('an unknown priority is refused before the write', () => {
  for (const bad of ['urgent', '', 5, null, ['high']]) {
    const hive = fakeHive();
    assert.deepEqual(patchTaskFromUi(hive, 'c', { priority: bad }), { ok: false, error: priorityError() });
    assert.deepEqual(hive.calls, []);
  }
});

test('a patch without priority (the humanQA edit) passes through untouched', () => {
  const hive = fakeHive();
  const patch = { humanQA: [] };
  assert.deepEqual(patchTaskFromUi(hive, 'c', patch), { ok: true });
  assert.equal(hive.calls[0].id, 'c');
  assert.deepEqual(hive.calls[0].patch, { humanQA: [] });
});

test('a known priority is written normalised, and the caller patch is not mutated', () => {
  const hive = fakeHive();
  const patch = { priority: ' NEXT ', title: 'T' };
  assert.deepEqual(patchTaskFromUi(hive, 'c', patch), { ok: true });
  assert.deepEqual(hive.calls[0].patch, { priority: 'next', title: 'T' });
  assert.deepEqual(patch, { priority: ' NEXT ', title: 'T' });
});

test('end to end: Lime sets next on a real hive through the UI handler; an unknown word leaves the card alone', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ui-patch-'));
  const h = new HiveManager(() => home);
  t.after(async () => { await h.flushCommits(); rmTree(home); });
  await h.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  h.writeTasks([{ id: 'c', title: 'C', assignee: 'w1', status: 'todo', project: 'PokeCamp', priority: 'medium', dependsOn: [], createdAt: '2026-12-01T00:00:00Z' }]);
  const priorityOf = () => h.tasks().tasks.find((x) => x.id === 'c').priority;
  assert.deepEqual(patchTaskFromUi(h, 'c', { priority: 'next' }), { ok: true });
  assert.equal(priorityOf(), 'next');
  assert.deepEqual(patchTaskFromUi(h, 'c', { priority: 'urgent' }), { ok: false, error: priorityError() });
  assert.equal(priorityOf(), 'next');
});
