'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card 1984: work an agent leaves behind when its card is reassigned.
 * 1. A dirty worktree of another agent on a card branch with NO commits is refused (nothing lost).
 * 2. testsReady.worktree follows the branch to the new assignee's clone.
 * 3. The new assignee is told who held the card's work before.
 * 4. A dirty worktree is never force-removed at teardown.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, movedTestsReady, priorAssigneeLine } = loadTs('src/main/cardClone.ts');
const { removeWorktreeUnlessDirty } = loadTs('src/main/git.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-prior-')));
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
  git(repo, 'worktree', 'add', '-q', '-b', 'old/card-x', oldDir, 'main');
  const req = (extra = {}) => ({
    repo, cardId: 'card-x', base: 'main', own: newOwn, scratchRoots: [scratch],
    dir: path.join(newOwn, 'repo-New'), branch: 'new/card-x', ...extra
  });
  return { tmp, repo, oldDir, req };
}

test('a dirty worktree on a zero-commit card branch of another agent refuses the start', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.oldDir, 'wip.txt'), 'unsaved\n');
  const got = await ensureCardClone(f.req());
  assert.ok(!('cwd' in got), 'the start must be refused: ' + JSON.stringify(got));
  assert.equal(got.dirty?.path, f.oldDir);
  assert.equal(got.dirty?.count, 1);
  assert.match(got.error, /old\/card-x/);
  assert.ok(fs.existsSync(path.join(f.oldDir, 'wip.txt')), 'the old agent\'s file is untouched');
});

test('the agent\'s own dirty worktree under another scratch root is taken with its files, not refused as a dead holder', async (t) => {
  const f = fixture(t);
  const otherRoot = path.join(f.tmp, 'other-scratch');
  const mine = path.join(otherRoot, 'new-1', 'repo-Legacy');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'new/card-x', mine, 'main');
  fs.writeFileSync(path.join(mine, 'wip.txt'), 'unsaved\n');
  const got = await ensureCardClone(f.req({ scratchRoots: [path.join(f.tmp, 'scratch'), otherRoot] }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(fs.readFileSync(path.join(got.cwd, 'wip.txt'), 'utf8'), 'unsaved\n');
  assert.equal(git(got.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'new/card-x');
});

test('a clean zero-commit worktree of another agent does not block the start and is named as prior', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.deepEqual(got.prior, { holder: 'old-1', branch: 'old/card-x' });
});

test('a worktree on another card is not a prior assignee and never refuses', async (t) => {
  const f = fixture(t);
  const other = path.join(path.dirname(f.oldDir), 'repo-Other');
  git(f.repo, 'worktree', 'add', '-q', '-b', 'old/card-y', other, 'main');
  fs.writeFileSync(path.join(other, 'wip.txt'), 'unsaved\n');
  const got = await ensureCardClone(f.req({ cardId: 'card-z', branch: 'new/card-z' }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.prior, undefined);
});

test('movedTestsReady points the worktree at the new clone when the branch is the same', () => {
  const ready = { branch: 'b/card-x', worktree: '/old/wt', head: 'abc', then: 'implement', declaredAt: 't' };
  assert.deepEqual(movedTestsReady(ready, 'b/card-x', '/new/wt'), { ...ready, worktree: '/new/wt' });
  assert.equal(movedTestsReady(ready, 'b/card-x', '/old/wt'), null);
  assert.equal(movedTestsReady(ready, 'other/card-x', '/new/wt'), null);
  assert.equal(movedTestsReady(undefined, 'b/card-x', '/new/wt'), null);
});

test('movedTestsReady follows the new clone when a takeover dropped the branch', () => {
  const ready = { branch: undefined, worktree: '/old/wt', head: 'abc', then: 'implement', declaredAt: 't' };
  assert.deepEqual(movedTestsReady(ready, 'b/card-x', '/new/wt'), { ...ready, worktree: '/new/wt' });
  assert.equal(movedTestsReady(ready, 'b/card-x', '/old/wt'), null);
});

test('priorAssigneeLine names the prior holder and branch', () => {
  const line = priorAssigneeLine({ holder: 'old-1', branch: 'old/card-x' });
  assert.match(line, /old-1/);
  assert.match(line, /old\/card-x/);
  assert.equal(priorAssigneeLine(undefined), '');
});

test('removeWorktreeUnlessDirty keeps a dirty worktree and removes a clean one', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.oldDir, 'wip.txt'), 'unsaved\n');
  const kept = await removeWorktreeUnlessDirty(f.repo, f.oldDir);
  assert.equal(kept.ok, false);
  assert.equal(kept.kept, true);
  assert.ok(fs.existsSync(path.join(f.oldDir, 'wip.txt')));
  fs.rmSync(path.join(f.oldDir, 'wip.txt'));
  const gone = await removeWorktreeUnlessDirty(f.repo, f.oldDir);
  assert.equal(gone.ok, true);
  assert.ok(!fs.existsSync(f.oldDir));
});
