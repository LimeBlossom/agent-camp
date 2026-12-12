'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-clone-submodule-warning-too-loose: a submodule error is a warning only when the submodule is
 * truly usable (HEAD is the pinned commit and the tree is populated); a sound-looking checkout on the
 * wrong commit or emptied holds the card. A persistent warning is logged once per worktree+message. The
 * clone request hive.ts passes carries the queued-run wiring, built by cardCloneRequest.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, cardCloneRequest, warnOnce } = loadTs('src/main/cardClone.ts');
const { submoduleVerdict } = loadTs('src/main/worktreeSubmodules.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const mkTmp = (t, p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); t.after(() => rmTree(d)); return d; };

function fixture(t) {
  const tmp = mkTmp(t, 'md-strict-');
  const sub = path.join(tmp, 'lib');
  fs.mkdirSync(sub);
  git(sub, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(sub, 'lib.txt'), 'lib\n');
  git(sub, 'add', 'lib.txt');
  git(sub, 'commit', '-q', '-m', 'Lib');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'Assets/Lib');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const req = { repo, base: 'lime/local', own, scratchRoots: [scratch], dir: path.join(own, 'repo-Fx'), cardId: 'card-a', branch: 'fx/card-a' };
  return { tmp, sub, repo, req };
}

const ERR = ['Assets/Lib: step failed'];
const report = (cwd) => ({ worktree: cwd, fixed: [], skipped: [], errors: ERR });

test('a usable submodule (pinned HEAD, populated) with an error is only a warning', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req);
  assert.ok('cwd' in got, JSON.stringify(got));
  const v = await submoduleVerdict(got.cwd, report(got.cwd));
  assert.deepEqual(v.blocking, []);
  assert.deepEqual(v.warnings, ERR);
});

test('a sound-looking submodule on the wrong commit holds', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req);
  const subDir = path.join(got.cwd, 'Assets', 'Lib');
  fs.writeFileSync(path.join(subDir, 'more.txt'), 'more\n');
  git(subDir, 'add', 'more.txt');
  git(subDir, 'commit', '-q', '-m', 'Drift');
  const v = await submoduleVerdict(got.cwd, report(got.cwd));
  assert.equal(v.blocking.length, 1, 'HEAD is not the pinned commit');
  assert.deepEqual(v.warnings, []);
});

test('a sound-looking submodule with an emptied tree holds', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req);
  fs.rmSync(path.join(got.cwd, 'Assets', 'Lib', 'lib.txt'));
  const v = await submoduleVerdict(got.cwd, report(got.cwd));
  assert.equal(v.blocking.length, 1, 'the tree is not populated');
});

test('a pin whose commit is absent from the module store holds the card', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.sub, 'lib.txt'), 'newer\n');
  git(f.sub, 'commit', '-q', '-am', 'Newer');
  const sha = git(f.sub, 'rev-parse', 'HEAD');
  git(f.repo, 'update-index', '--cacheinfo', `160000,${sha},Assets/Lib`);
  git(f.repo, 'commit', '-q', '-m', 'Bump pin');
  const got = await ensureCardClone(f.req);
  assert.ok(!('cwd' in got), 'the card must not start on a submodule that cannot reach its pin');
  assert.equal(got.hold, true);
  assert.match(got.error, /Assets\/Lib/);
});

test('warnOnce: a persistent warning is logged once per key and message, a new message logs again', () => {
  const once = warnOnce();
  assert.equal(once('w1|card', ['a']), true);
  assert.equal(once('w1|card', ['a']), false, 'same warning, same worktree: silent');
  assert.equal(once('w2|card', ['a']), true, 'another worktree logs');
  assert.equal(once('w1|card', ['a', 'b']), true, 'a changed message logs');
  assert.equal(once('w1|card', []), false, 'no warning logs nothing');
  assert.equal(once('w1|card', ['a']), true, 'after it cleared, a recurrence logs again');
});

test('the clone request hive.ts passes carries the queued-run wiring for the hive root', (t) => {
  const tmp = mkTmp(t, 'md-strict-wire-');
  const wt = path.join(tmp, 'Repo-x');
  fs.mkdirSync(path.join(wt, 'Game'), { recursive: true });
  const q = path.join(tmp, 'hive', 'agents', 'fx-1', 'unity-requests');
  fs.mkdirSync(q, { recursive: true });
  fs.writeFileSync(path.join(q, 'r.json'), JSON.stringify({ project: path.join(wt, 'Game') }));
  const req = cardCloneRequest({
    hiveRoot: path.join(tmp, 'hive'), repo: '/r', base: 'b', own: '/o', dir: wt, branch: 'x', cardId: 'c',
    scratchRoots: ['/s'], liveHolder: () => null
  });
  assert.equal(typeof req.queuedUnityRuns, 'function', 'queuedUnityRuns is wired');
  assert.equal(req.queuedUnityRuns('fx-1', wt), 1);
  assert.equal(req.queuedUnityRuns('fx-2', wt), 0);
  assert.equal(req.dir, wt);
});
