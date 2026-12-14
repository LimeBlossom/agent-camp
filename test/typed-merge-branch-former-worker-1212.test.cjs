'use strict';
// Card 1212: a small-lane done from a worker the card moved to still resolves the former worker's branch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { typedMergeBranch } = loadTs('src/main/harnessFfMerge.ts');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const roster = [{ id: 'bulbasaur-muek49ok', name: 'Bulbasaur' }, { id: 'tepig-abc123', name: 'Tepig' }, { id: 'squirtle-xyz', name: 'Squirtle' }];
const ID = 'task-20261207-2149fu-tautology';

function repoWith(t, branches) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tmb-1212-'));
  t.after(() => rmTree(d));
  git(d, 'init', '-q', '-b', 'master');
  git(d, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  for (const b of branches) git(d, 'branch', b);
  return d;
}

test('a card with no branch fields resolves the one other worker branch that exists', (t) => {
  const repo = repoWith(t, [`tepig/${ID}`]);
  assert.equal(typedMergeBranch(repo, { id: ID }, 'bulbasaur-muek49ok', roster), `tepig/${ID}`);
});

test('the sender own branch still wins over a former worker branch', (t) => {
  const repo = repoWith(t, [`tepig/${ID}`, `bulbasaur/${ID}`]);
  assert.equal(typedMergeBranch(repo, { id: ID }, 'bulbasaur-muek49ok', roster), `bulbasaur/${ID}`);
});

test('two former workers branches are ambiguous and resolve nothing', (t) => {
  const repo = repoWith(t, [`tepig/${ID}`, `squirtle/${ID}`]);
  assert.equal(typedMergeBranch(repo, { id: ID }, 'bulbasaur-muek49ok', roster), null);
});

test('no branch anywhere resolves nothing', (t) => {
  const repo = repoWith(t, []);
  assert.equal(typedMergeBranch(repo, { id: ID }, 'bulbasaur-muek49ok', roster), null);
});
