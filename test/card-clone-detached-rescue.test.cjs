'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-detached-head-autosave: a worker worktree left on a detached HEAD whose commits sit on no
 * branch no longer blocks that worker's next card. The card clone saves them on
 * <agent>/rescue-<sha7> (no commit lost), reports it, and starts the card. A detached HEAD that
 * some branch already holds needs no rescue.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, rescuedCardId } = loadTs('src/main/cardClone.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-rescue-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const dir = path.join(own, 'repo-Fx');
  const req = (extra = {}) => ({
    repo, cardId: 'card-b', base: 'lime/local', own, scratchRoots: [scratch], dir, branch: 'fx/card-b', ...extra
  });
  return { repo, dir, req };
}

async function detachedWithCommit(f, message) {
  const first = await ensureCardClone(f.req({ branch: 'fx/card-a', cardId: 'card-a' }));
  assert.ok('cwd' in first, JSON.stringify(first));
  git(f.dir, 'switch', '--detach');
  fs.writeFileSync(path.join(f.dir, 'work.txt'), 'work\n');
  git(f.dir, 'add', 'work.txt');
  git(f.dir, 'commit', '-q', '-m', message);
  return git(f.dir, 'rev-parse', 'HEAD');
}

test('a detached HEAD with an unbranched commit is saved on a rescue branch and the card starts', async (t) => {
  const f = fixture(t);
  const sha = await detachedWithCommit(f, 'feat: the work (card card-a)');
  // the earlier card branch must not hold it, or it would not be unbranched
  assert.equal(git(f.repo, 'branch', '--contains', sha), '');

  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(git(f.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-b');
  const branch = 'fx-1/rescue-' + sha.slice(0, 7);
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/' + branch), sha, 'no commit is lost');
  assert.deepEqual(got.rescued && { branch: got.rescued.branch, sha: got.rescued.sha }, { branch, sha });
  assert.match(got.rescued.message, /card-a/);
});

test('a detached HEAD on a commit some branch already holds makes no rescue branch', async (t) => {
  const f = fixture(t);
  await ensureCardClone(f.req({ branch: 'fx/card-a', cardId: 'card-a' }));
  git(f.dir, 'switch', '--detach');
  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.rescued, undefined);
  assert.equal(git(f.repo, 'branch', '--list', '*rescue*'), '');
});

test('the rescued commit message names its card by a known id', () => {
  assert.equal(rescuedCardId('fix: x (card task-2026-lolwcz)', ['task-1', 'task-2026-lolwcz']), 'task-2026-lolwcz');
  assert.equal(rescuedCardId('nothing here', ['task-1']), null);
});
