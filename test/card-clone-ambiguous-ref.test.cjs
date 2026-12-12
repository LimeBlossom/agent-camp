'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-worktree-add-ambiguous-ref: a repo holding refs/heads/lime/local AND refs/remotes/lime/local
 * (a remote named "lime") makes the short name `lime/local` ambiguous, and git refuses it as a
 * start point ("ambiguous object name"). The card clone passes fully qualified refs, a refusal
 * carries git's own stderr, and a tree whose index already equals the target (a switch cut off
 * after the index moved but before HEAD did) is finished instead of parked or refused.
 */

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
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-ambig-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  // Remote "lime" with a branch "local": refs/remotes/lime/local beside refs/heads/lime/local.
  const remote = path.join(tmp, 'remote.git');
  git(tmp, 'clone', '-q', '--bare', repo, remote);
  git(remote, 'branch', 'local', 'lime/local');
  git(repo, 'remote', 'add', 'lime', remote);
  git(repo, 'fetch', '-q', 'lime');
  assert.ok(git(repo, 'for-each-ref', 'refs/remotes/lime/local'), 'fixture has the remote-tracking ref');
  const own = path.join(tmp, 'scratch', 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const req = (extra = {}) => ({
    repo, cardId: 'card-x', base: 'lime/local', own, scratchRoots: [path.join(tmp, 'scratch')],
    dir: path.join(own, 'repo-Fx'), branch: 'fx/card-x', ...extra
  });
  return { tmp, repo, own, req };
}

test('a new worktree starts off a base whose short name is also a remote-tracking ref', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(git(got.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-x');
  assert.equal(git(got.cwd, 'rev-parse', 'HEAD'), git(f.repo, 'rev-parse', 'refs/heads/lime/local'));
});

test('an existing worktree switches to a new branch off the ambiguous base', async (t) => {
  const f = fixture(t);
  const first = await ensureCardClone(f.req());
  assert.ok('cwd' in first, JSON.stringify(first));
  const second = await ensureCardClone(f.req({ cardId: 'card-y', branch: 'fx/card-y' }));
  assert.ok('cwd' in second, JSON.stringify(second));
  assert.equal(git(second.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-y');
});

test('a refusal carries git\'s stderr verbatim', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req({ base: 'no-such-base' }));
  assert.ok('error' in got);
  assert.match(got.error, /fatal: .*no-such-base/i, got.error);
});

test('a tree whose index already equals the target is finished, not parked or refused', async (t) => {
  const f = fixture(t);
  const first = await ensureCardClone(f.req());
  assert.ok('cwd' in first);
  // The old card moves on; the base moves on; then a switch is cut off after the index moved.
  fs.writeFileSync(path.join(first.cwd, 'old.txt'), 'old\n');
  git(first.cwd, 'add', 'old.txt');
  git(first.cwd, 'commit', '-q', '-m', 'Old card work');
  const oldHead = git(first.cwd, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.repo, 'b.txt'), 'two\n');
  git(f.repo, 'add', 'b.txt');
  git(f.repo, 'commit', '-q', '-m', 'Base moves');
  git(first.cwd, 'read-tree', '-u', '--reset', 'refs/heads/lime/local');
  assert.ok(git(first.cwd, 'status', '--porcelain').length > 0, 'fixture is half switched');
  const got = await ensureCardClone(f.req({ cardId: 'card-y', branch: 'fx/card-y' }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.parked, undefined, 'nothing was parked: the staged files were the target\'s own');
  assert.equal(git(got.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-y');
  assert.equal(git(got.cwd, 'status', '--porcelain'), '');
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/fx/card-x'), oldHead, 'the old branch keeps its commits');
});

test('a staged tree that differs from the target is still parked, never discarded', async (t) => {
  const f = fixture(t);
  const first = await ensureCardClone(f.req());
  assert.ok('cwd' in first);
  fs.writeFileSync(path.join(first.cwd, 'mine.txt'), 'mine\n');
  git(first.cwd, 'add', 'mine.txt');
  const got = await ensureCardClone(f.req({ cardId: 'card-y', branch: 'fx/card-y' }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.ok(got.parked, 'the staged file was parked');
  assert.equal(git(f.repo, 'show', 'refs/heads/fx/card-x:mine.txt'), 'mine');
});
