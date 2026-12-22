'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * A card worktree that vanishes between the "exists" check and the branch switch (scratch
 * cleanup, a racing delete) is recreated, and a git run in a missing directory names it
 * instead of reporting "spawn git ENOENT".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, gitRun } = loadTs('src/main/cardClone.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-vanish-')));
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
  const req = (extra = {}) => ({ repo, cardId: 'card-b', base: 'lime/local', own, scratchRoots: [scratch], dir, branch: 'fx/card-b', ...extra });
  return { tmp, repo, dir, req };
}

test('a worktree deleted before the switch is recreated, not refused with spawn git ENOENT', async (t) => {
  const f = fixture(t);
  const first = await ensureCardClone(f.req({ branch: 'fx/card-a', cardId: 'card-a' }));
  assert.ok('cwd' in first, JSON.stringify(first));
  let deleted = 0;
  const got = await ensureCardClone(f.req({
    queuedUnityRuns: () => { if (!deleted++) fs.rmSync(f.dir, { recursive: true, force: true }); return 0; }
  }));
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(git(f.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-b');
});

test('a git run in a missing directory names the directory', async (t) => {
  const f = fixture(t);
  const gone = path.join(f.tmp, 'nope');
  const r = await gitRun(gone, ['status']);
  assert.equal(r.out, null);
  assert.ok(r.err.includes(gone), r.err);
  assert.doesNotMatch(r.err, /ENOENT/);
});
