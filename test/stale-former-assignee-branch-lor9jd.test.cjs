'use strict';

/** Card lor9jd: a declared branch in another worker's namespace never wins over the sender's own work. */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { typedMergeBranch } = loadTs('src/main/harnessFfMerge.ts');

const roster = [{ id: 'grookey-abc123', name: 'Grookey' }, { id: 'squirtle-def456', name: 'Squirtle' }];
const gitFor = (existing) => (_repo, args) => {
  const ref = args.map((a) => String(a).replace(/^refs\/heads\//, '').replace(/\^\{commit\}$/, '')).find((a) => existing.has(a));
  return { status: ref ? 0 : 1, stdout: 'abc\n', stderr: '' };
};

test('a stale former assignee branch does not win over the new worker convention branch', () => {
  const git = gitFor(new Set(['squirtle/old-work', 'grookey/c']));
  assert.equal(typedMergeBranch('/repo', { id: 'c', branch: 'squirtle/old-work' }, 'grookey-abc123', roster, git), 'grookey/c');
});

test('a stale former assignee branch alone resolves no merge branch', () => {
  const git = gitFor(new Set(['squirtle/old-work', 'scratch/x']));
  assert.equal(typedMergeBranch('/repo', { id: 'c', branch: 'squirtle/old-work', resolvedBranch: 'squirtle/old-work' }, 'grookey-abc123', roster, git), null);
});

test('the sender own branch and a shared branch stay declared', () => {
  const git = gitFor(new Set(['grookey/odd', 'lime/shared', 'squirtle/old-work']));
  assert.equal(typedMergeBranch('/repo', { id: 'c', branch: 'grookey/odd' }, 'grookey-abc123', roster, git), 'grookey/odd');
  assert.equal(typedMergeBranch('/repo', { id: 'c', branch: 'lime/shared' }, 'grookey-abc123', roster, git), 'lime/shared');
});
