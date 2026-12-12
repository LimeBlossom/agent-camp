'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card 2180 (Lime's option B): worktree folders are named for the card, not the agent.
 * 1. cloneFolder is `<Repo>-<card number>`; a takeover moves the prior holder's folder, never copies it.
 * 2. A new card takes over a clean folder of a merged card in that repo (Library kept warm);
 *    a new worktree is added only when none is free.
 * 3. A dirty, unmerged, live-held or Unity-queued folder is never recycled.
 * 4. A legacy `<Repo>-<agent>` folder holding the current card is renamed to the card's folder.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, cloneFolder } = loadTs('src/main/cardClone.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const LIBRARY_MARK = path.join('Library', 'warm.bin');

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-cardfolder-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'Library/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  const other = path.join(scratch, 'old-1');
  fs.mkdirSync(own, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  /** A worktree with a warm (ignored) Library, on `branch` off the base, with `commits` card commits. */
  const tree = (dir, branch, commits = 0) => {
    git(repo, 'worktree', 'add', '-q', '-b', branch, dir, 'lime/local');
    fs.mkdirSync(path.join(dir, 'Library'), { recursive: true });
    fs.writeFileSync(path.join(dir, LIBRARY_MARK), 'cache\n');
    for (let i = 0; i < commits; i++) {
      fs.writeFileSync(path.join(dir, `w${i}.txt`), 'work\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', `work ${i}`);
    }
    return dir;
  };
  const merge = (branch) => git(repo, 'merge', '-q', '--ff-only', branch);
  const req = (cardId, branch, extra = {}) => ({
    repo, cardId, base: 'lime/local', own, scratchRoots: [scratch],
    dir: path.join(own, cloneFolder(repo, cardId)), branch, ...extra
  });
  const worktrees = () => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
  return { tmp, repo, scratch, own, other, tree, merge, req, worktrees };
}

test('step 1: cloneFolder names the folder for the card number, not the agent', () => {
  assert.equal(cloneFolder('/x/GravityTactics', 'task-20261207042932-2180'), 'GravityTactics-2180');
  assert.equal(cloneFolder('/x/GravityTactics', 'losqh0'), 'GravityTactics-losqh0');
  assert.equal(cloneFolder('/x/Gravity Tactics', 'wwr-junk-view'), 'Gravity-Tactics-wwr-junk-view');
});

test('step 1: a takeover moves the prior holder\'s card folder to the new holder instead of copying', async (t) => {
  const f = fixture(t);
  const old = f.tree(path.join(f.other, cloneFolder(f.repo, 'card-x')), 'old/card-x', 1);
  const before = f.worktrees();
  const got = await ensureCardClone(f.req('card-x', 'old/card-x'));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.cwd, path.join(f.own, 'repo-card-x'));
  assert.equal(fs.existsSync(old), false, 'the prior folder moved away');
  assert.equal(fs.readFileSync(path.join(got.cwd, LIBRARY_MARK), 'utf8'), 'cache\n', 'its Library came along');
  assert.equal(git(got.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'old/card-x');
  assert.equal(f.worktrees(), before, 'no worktree was added');
});

test('step 2: a new card takes over a clean folder of a merged card, keeping its Library', async (t) => {
  const f = fixture(t);
  const done = f.tree(path.join(f.own, cloneFolder(f.repo, 'card-a')), 'fx/card-a', 1);
  f.merge('fx/card-a');
  const before = f.worktrees();
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b'));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.cwd, path.join(f.own, 'repo-card-b'));
  assert.equal(fs.existsSync(done), false, 'the finished folder was renamed for the new card');
  assert.equal(fs.readFileSync(path.join(got.cwd, LIBRARY_MARK), 'utf8'), 'cache\n');
  assert.equal(git(got.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-b');
  assert.equal(git(got.cwd, 'rev-parse', 'HEAD'), git(f.repo, 'rev-parse', 'refs/heads/lime/local'), 'it starts at the base');
  assert.equal(f.worktrees(), before, 'no worktree was added');
});

test('step 2: a dead agent\'s merged clean folder is recycled too', async (t) => {
  const f = fixture(t);
  const done = f.tree(path.join(f.other, cloneFolder(f.repo, 'card-a')), 'old/card-a', 1);
  f.merge('old/card-a');
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b', { liveHolder: () => null }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(fs.existsSync(done), false);
  assert.ok(fs.existsSync(path.join(got.cwd, LIBRARY_MARK)));
});

test('step 2: with no free folder a new worktree is added', async (t) => {
  const f = fixture(t);
  const before = f.worktrees();
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b'));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.cwd, path.join(f.own, 'repo-card-b'));
  assert.equal(f.worktrees(), before + 1);
});

const untouched = (f, dir, branch) => {
  assert.ok(fs.existsSync(dir), dir + ' must stay');
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
};

test('step 3: a dirty folder of a merged card is never recycled', async (t) => {
  const f = fixture(t);
  const done = f.tree(path.join(f.own, cloneFolder(f.repo, 'card-a')), 'fx/card-a', 1);
  f.merge('fx/card-a');
  fs.writeFileSync(path.join(done, 'wip.txt'), 'unsaved\n');
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b'));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.notEqual(got.cwd, done);
  untouched(f, done, 'fx/card-a');
  assert.ok(fs.existsSync(path.join(done, 'wip.txt')));
});

test('step 3: an unmerged folder is never recycled', async (t) => {
  const f = fixture(t);
  const open = f.tree(path.join(f.own, cloneFolder(f.repo, 'card-a')), 'fx/card-a', 1);
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b'));
  assert.ok('cwd' in got, JSON.stringify(got));
  untouched(f, open, 'fx/card-a');
});

test('step 3: a folder with queued or running Unity runs is never touched', async (t) => {
  const f = fixture(t);
  const done = f.tree(path.join(f.own, cloneFolder(f.repo, 'card-a')), 'fx/card-a', 1);
  f.merge('fx/card-a');
  const queued = (id, wt) => (fs.realpathSync(wt) === fs.realpathSync(done) ? 1 : 0);
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b', { queuedUnityRuns: queued }));
  assert.ok('cwd' in got, JSON.stringify(got));
  untouched(f, done, 'fx/card-a');
});

test('step 3: a merged folder of another agent with a live session is not recycled', async (t) => {
  const f = fixture(t);
  const done = f.tree(path.join(f.other, cloneFolder(f.repo, 'card-a')), 'old/card-a', 1);
  f.merge('old/card-a');
  const live = (id) => (id === 'old-1' ? { card: 'card-q', atRest: true, atRestKnown: true } : null);
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b', { liveHolder: live }));
  assert.ok('cwd' in got, JSON.stringify(got));
  untouched(f, done, 'old/card-a');
});

test('step 4: a legacy agent-named folder holding the current card is renamed to the card folder', async (t) => {
  const f = fixture(t);
  const legacy = f.tree(path.join(f.own, 'repo-Fx'), 'fx/card-b', 1);
  const before = f.worktrees();
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b'));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(got.cwd, path.join(f.own, 'repo-card-b'));
  assert.equal(fs.existsSync(legacy), false);
  assert.ok(fs.existsSync(path.join(got.cwd, 'w0.txt')));
  assert.ok(fs.existsSync(path.join(got.cwd, LIBRARY_MARK)));
  assert.equal(f.worktrees(), before);
});

test('step 4: a legacy agent-named folder on a merged card becomes recyclable', async (t) => {
  const f = fixture(t);
  const legacy = f.tree(path.join(f.own, 'repo-Fx'), 'fx/card-a', 1);
  f.merge('fx/card-a');
  const got = await ensureCardClone(f.req('card-b', 'fx/card-b'));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(fs.existsSync(legacy), false);
  assert.ok(fs.existsSync(path.join(got.cwd, LIBRARY_MARK)));
});
