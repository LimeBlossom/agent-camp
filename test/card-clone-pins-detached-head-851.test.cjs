'use strict';

require('../test-support/fixture-identity.cjs');

// Card 851: the old owner's detached HEAD carrying the card's commits is pinned on a branch of the card,
// and the new claimer's clone names it as the prior assignee.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { ensureCardClone } = loadTs('src/main/cardClone.ts');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pin-851-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const oldOwn = path.join(scratch, 'old-1');
  const newOwn = path.join(scratch, 'new-1');
  fs.mkdirSync(oldOwn, { recursive: true });
  fs.mkdirSync(newOwn, { recursive: true });
  const oldDir = path.join(oldOwn, 'repo-Old');
  git(repo, 'worktree', 'add', '-q', '--detach', oldDir, 'main');
  const req = { repo, cardId: 'card-851', base: 'main', own: newOwn, scratchRoots: [scratch], dir: path.join(newOwn, 'repo-New'), branch: 'new/card-851' };
  return { repo, oldDir, req };
}

test('a detached head with the card\'s commits is pinned and named as prior', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.oldDir, 'b.txt'), 'two\n');
  git(f.oldDir, 'add', 'b.txt');
  git(f.oldDir, 'commit', '-q', '-m', 'Finish card 851 work');
  const sha = git(f.oldDir, 'rev-parse', 'HEAD');
  const got = await ensureCardClone(f.req);
  assert.ok('cwd' in got, JSON.stringify(got));
  const name = 'rescue/card-851/old-1-' + sha.slice(0, 7);
  assert.deepEqual(got.prior, { holder: 'old-1', branch: name });
  assert.equal(git(f.repo, 'rev-parse', name), sha);
  // a retried start names the same branch again
  const again = await ensureCardClone(f.req);
  assert.ok('cwd' in again, JSON.stringify(again));
  assert.deepEqual(again.prior, { holder: 'old-1', branch: name });
});

test('a detached head without commits of the card is left alone', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.oldDir, 'b.txt'), 'two\n');
  git(f.oldDir, 'add', 'b.txt');
  git(f.oldDir, 'commit', '-q', '-m', 'Unrelated');
  const got = await ensureCardClone(f.req);
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.prior, undefined);
  assert.equal(git(f.repo, 'branch', '--list', 'rescue/*'), '');
});
