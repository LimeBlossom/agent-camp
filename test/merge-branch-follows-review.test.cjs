'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { typedMergeBranch } = loadTs('src/main/harnessFfMerge.ts');

const roster = [{ id: 'bulbasaur-abc123', name: 'Bulbasaur' }];
const existing = new Set(['bulbasaur/c', 'bulbasaur/c-work']);
const gitCmd = (_repo, args) => {
  const ref = args.find((a) => String(a).startsWith('refs/heads/'))?.slice('refs/heads/'.length).replace(/\^\{commit\}$/, '');
  return { status: ref && existing.has(ref) ? 0 : 1, stdout: 'abc\n', stderr: '' };
};
const card = { id: 'c', testsReady: { branch: 'bulbasaur/c-work', head: 'tests' } };

test('an accepted review merges the branch it reviewed, not an older convention branch', () => {
  const accepted = { ...card, reviewPassed: { branch: 'bulbasaur/c-work', head: 'reviewed' } };
  assert.equal(typedMergeBranch('/repo', accepted, 'bulbasaur-abc123', roster, gitCmd), 'bulbasaur/c-work');
});

test('without a passed review the convention branch still comes first', () => {
  assert.equal(typedMergeBranch('/repo', card, 'bulbasaur-abc123', roster, gitCmd), 'bulbasaur/c');
});

test('a branch typed on the card still outranks the reviewed one', () => {
  const typed = { ...card, branch: 'bulbasaur/c', reviewPassed: { branch: 'bulbasaur/c-work', head: 'reviewed' } };
  assert.equal(typedMergeBranch('/repo', typed, 'bulbasaur-abc123', roster, gitCmd), 'bulbasaur/c');
});
