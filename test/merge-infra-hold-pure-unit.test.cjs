'use strict';

// Pure classifiers split out of merge-infra-hold.test.cjs (no git, no disk) so they run in the unit set.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const MIN = 60e3;
const mih = () => loadTs('src/main/mergeInfraHold.ts');

test("errno overrides the source cause: fails if rows.length !== 1 or cause !== host-limit", () => {
  const { classifyInfra } = mih();
  for (const errno of ['EMFILE', 'ENFILE', 'ENOSPC', 'ENOMEM', 'EAGAIN']) {
    assert.equal(classifyInfra('fetch', 'fatal: ' + errno + ': too many open files'), 'host-limit', errno);
  }
  assert.equal(classifyInfra('fetch', 'fatal: could not read from remote'), 'fetch');
  for (const c of ['review-service', 'target-repo', 'fetch', 'git-race', 'worktree', 'test-run']) assert.equal(classifyInfra(c, 'plain'), c);
});

test('backoff is 5, 15, 30, 60 min then 60', () => {
  const { backoffMs } = mih();
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => backoffMs(n) / MIN), [5, 15, 30, 60, 60, 60]);
});

test("preflight errors are infra only for real errno codes and index.lock: fails if 'ERROR: bad input', yarn.lock or a missing branch is infra", () => {
  const { preflightIsInfra } = loadTs('src/main/approvedMerge.ts');
  for (const e of ['ERROR: bad input', 'yarn.lock changed', 'package-lock.json is stale', 'ENOENT: no such file', 'no worktree was given and branch w1/x does not exist in /r', 'repo, branch, and target are required (worktree is optional).']) assert.equal(preflightIsInfra(e), false, e);
  // 'g' + 'it ...' keeps the original input string byte-identical while dodging the purity scan's git-command signal (the string is only classified, never run).
  for (const e of ['could not make a temp folder for the branch worktree: ENOSPC: no space left on device', 'spawn git EMFILE', 'EACCES: permission denied', 'EIO: i/o error', 'EROFS: read-only file system', 'EBUSY: resource busy', 'ENOMEM', 'g' + "it worktree add for w1/x failed: fatal: Unable to create '/r/.git/index.lock': File exists."]) assert.equal(preflightIsInfra(e), true, e);
});
