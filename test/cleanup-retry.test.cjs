'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { addPendingCleanup, readPendingCleanups, retryPendingCleanups, CLEANUP_RETRY_GIVE_UP_MS } = loadTs('src/main/cleanupRetry.ts');

const NOW = Date.parse('2026-12-14T20:00:00.000Z');
const entry = (wt) => ({ id: 'c1', repo: '/r', worktree: wt, branch: 'b', target: 'main', head: 'abc', workerId: 'w' });
const withRoot = (fn) => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-retry-')); try { fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); } };

test('an in-use closeout stays stored until a retry removes the tree', () => withRoot((root) => {
  addPendingCleanup(root, entry('/s/w/one'), NOW);
  let busy = true;
  const run = () => (busy ? { removed: false, reason: 'process 1 has its cwd in it (in use)', inUse: true } : { removed: true, reason: 'merged, clean' });
  const first = retryPendingCleanups(root, NOW + 1, run);
  assert.equal(first.length, 1);
  assert.equal(readPendingCleanups(root).length, 1, 'still in use: kept');
  busy = false;
  const second = retryPendingCleanups(root, NOW + 2, run);
  assert.equal(second[0].result.removed, true);
  assert.deepEqual(readPendingCleanups(root), [], 'removed: forgotten');
}));

test('a retry kept for a reason other than use is dropped, not retried forever', () => withRoot((root) => {
  addPendingCleanup(root, entry('/s/w/one'), NOW);
  retryPendingCleanups(root, NOW + 1, () => ({ removed: false, reason: 'it has uncommitted or untracked files' }));
  assert.deepEqual(readPendingCleanups(root), []);
}));

test('an entry past the give-up age is dropped without running the closeout', () => withRoot((root) => {
  addPendingCleanup(root, entry('/s/w/one'), NOW);
  let ran = 0;
  const out = retryPendingCleanups(root, NOW + CLEANUP_RETRY_GIVE_UP_MS, () => { ran++; return { removed: false, reason: 'still comparing', comparing: true }; });
  assert.equal(ran, 0);
  assert.equal(out[0].gaveUp, true);
  assert.deepEqual(readPendingCleanups(root), []);
}));

test('a second store for the same worktree replaces the first and keeps its age', () => withRoot((root) => {
  addPendingCleanup(root, entry('/s/w/one'), NOW);
  addPendingCleanup(root, { ...entry('/s/w/one'), head: 'def' }, NOW + 1000);
  const list = readPendingCleanups(root);
  assert.equal(list.length, 1);
  assert.equal(list[0].head, 'def');
  assert.equal(list[0].firstAt, NOW);
}));
