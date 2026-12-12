'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-worktree-submodule-symlink-path: a card worktree created through a symlinked scratch root
 * (the /media/... path of /home/.../.hive-scratch) must get submodules that open. Paths git writes
 * are real paths, so a symlink spelling in the worktree path made relative gitdir / core.worktree
 * links resolve wrong. Creation resolves the scratch root first, and a submodule that cannot be
 * initialised fails the start with its cause named.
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
const { ensureSubmodules } = loadTs('src/main/worktreeSubmodules.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

/** A repo with one submodule; the scratch root is a symlink to a real folder. */
function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-subsym-')));
  t.after(() => rmTree(tmp));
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
  // The scratch root as the user reaches it: a symlink to the real folder.
  const realScratch = path.join(tmp, 'real-scratch');
  fs.mkdirSync(realScratch);
  const link = path.join(tmp, 'link-scratch');
  fs.symlinkSync(realScratch, link);
  const own = path.join(link, 'fx-1');
  fs.mkdirSync(path.join(realScratch, 'fx-1'));
  const req = (extra = {}) => ({
    repo, cardId: 'card-b', base: 'lime/local', own, scratchRoots: [link],
    dir: path.join(own, 'repo-Fx'), branch: 'fx/card-b', ...extra
  });
  return { tmp, repo, req };
}

function submoduleOk(cwd) {
  const out = git(cwd, 'submodule', 'status');
  assert.ok(out.length > 0, 'submodule status lists the submodule');
  for (const line of out.split('\n')) assert.doesNotMatch(line, /^-/, `uninitialised: ${line}`);
  assert.ok(fs.existsSync(path.join(cwd, 'Assets', 'Lib', 'lib.txt')), 'submodule files are present');
  assert.equal(git(path.join(cwd, 'Assets', 'Lib'), 'rev-parse', '--show-toplevel'), fs.realpathSync(path.join(cwd, 'Assets', 'Lib')));
}

test('a worktree created through a symlinked scratch root has working submodules', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  submoduleOk(got.cwd);
});

test('a submodule that cannot be initialised fails the start, naming the submodule', async (t) => {
  const f = fixture(t);
  // The main checkout's module store is present but is not a repository: the clone from it fails.
  const store = path.join(f.repo, '.git', 'modules', 'Assets/Lib');
  rmTree(store);
  fs.mkdirSync(store);
  fs.writeFileSync(path.join(store, 'HEAD'), 'ref: refs/heads/main\n');
  const got = await ensureCardClone(f.req());
  assert.ok(!('cwd' in got), 'the start must fail');
  assert.match(got.error, /Assets\/Lib/);
});

test('ensureSubmodules on a symlinked worktree path repairs the links to real paths', async (t) => {
  const f = fixture(t);
  const got = await ensureCardClone(f.req());
  assert.ok('cwd' in got, JSON.stringify(got));
  const link = path.join(f.tmp, 'alias');
  fs.symlinkSync(got.cwd, link);
  const rep = await ensureSubmodules(path.join(link));
  assert.deepEqual(rep.errors, []);
  submoduleOk(got.cwd);
});
