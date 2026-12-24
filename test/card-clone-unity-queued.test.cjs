'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-no-switch-worktree-under-queued-unity: a worker whose card is blocked on its own queued or
 * running Unity broker runs keeps its worktree. The card clone never switches a checkout to
 * another card's branch (its own, or a released holder's) while that agent has Unity runs queued
 * or running there: the start is deferred with the reason, and the next wake resumes once the runs
 * finish.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, unityQueuedRuns } = loadTs('src/main/cardClone.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-unityq-')));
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
  const req = (extra = {}) => ({
    repo, cardId: 'card-b', base: 'lime/local', own, scratchRoots: [scratch],
    dir: path.join(own, 'repo-Fx'), branch: 'fx/card-b', ...extra
  });
  return { tmp, repo, scratch, own, dir: path.join(own, 'repo-Fx'), req };
}

test('a worker with queued Unity runs in its worktree is not switched to another card', async (t) => {
  const f = fixture(t);
  const first = await ensureCardClone(f.req({ branch: 'fx/card-a', cardId: 'card-a' }));
  assert.ok('cwd' in first, JSON.stringify(first));
  fs.writeFileSync(path.join(f.dir, 'phone.cs'), 'uncommitted\n');
  const before = git(f.repo, 'rev-parse', 'refs/heads/fx/card-a');

  const got = await ensureCardClone(f.req({ queuedUnityRuns: (id) => (id === 'fx-1' ? 2 : 0) }));
  assert.ok(!('cwd' in got), 'the start must be deferred');
  assert.match(got.error, /2 Unity runs/);
  assert.match(got.error, /fx\/card-a/);
  assert.equal(git(f.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-a', 'HEAD stays on the blocked card');
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/fx/card-a'), before, 'no leftover work is parked');
  assert.ok(fs.existsSync(path.join(f.dir, 'phone.cs')), 'the uncommitted file is untouched');
  assert.notEqual(got.hold, true, 'a deferral is retried on a later wake, not held for the Boss');
});

test('once the queued Unity runs finish, the normal pick resumes and switches the worktree', async (t) => {
  const f = fixture(t);
  await ensureCardClone(f.req({ branch: 'fx/card-a', cardId: 'card-a' }));
  const deferred = await ensureCardClone(f.req({ queuedUnityRuns: () => 1 }));
  assert.ok(!('cwd' in deferred));
  const got = await ensureCardClone(f.req({ queuedUnityRuns: () => 0 }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(git(f.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-b');
});

test('a released holder with queued Unity runs keeps its checkout', async (t) => {
  const f = fixture(t);
  const holderDir = path.join(f.scratch, 'fx-2', 'repo-Fx');
  fs.mkdirSync(path.dirname(holderDir), { recursive: true });
  git(f.repo, 'worktree', 'add', '-q', '-b', 'fx/card-b', holderDir, 'lime/local');
  const got = await ensureCardClone(f.req({ queuedUnityRuns: (id) => (id === 'fx-2' ? 1 : 0) }));
  assert.ok(!('cwd' in got), 'the holder checkout must not be released');
  assert.match(got.error, /fx-2/);
  assert.deepEqual(got.busyHolder, { holder: 'fx-2', path: holderDir, branch: 'fx/card-b' }, 'a typed wait, so the pool offers the worker another card');
  assert.equal(git(holderDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-b');
});

test('unityQueuedRuns counts an agent\'s queued and running requests', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-unityq-count-')));
  t.after(() => rmTree(tmp));
  assert.equal(unityQueuedRuns(path.join(tmp, 'missing'), tmp), 0);
  const q = path.join(tmp, 'unity-requests');
  fs.mkdirSync(path.join(q, '.running'), { recursive: true });
  fs.mkdirSync(path.join(q, '.done'), { recursive: true });
  const req = JSON.stringify({ project: tmp });
  fs.writeFileSync(path.join(q, 'fat-e0.json'), req);
  fs.writeFileSync(path.join(q, 'fat-e1.json'), req);
  fs.writeFileSync(path.join(q, '.running', 'fat-e2.json'), req);
  fs.writeFileSync(path.join(q, '.done', 'old.json'), req);
  assert.equal(unityQueuedRuns(tmp, tmp), 3);
});
