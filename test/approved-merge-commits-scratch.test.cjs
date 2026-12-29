'use strict';

// Card 537: the scratch worktree a merge opens for its scoped tests. It goes with the run, and a dead Camp's is swept.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { test, PASS_TEST_FILE, RED_TEST, TARGET, floor, git, pruneApprovedScratch } = require('../test-support/approved-merge-fixture.cjs');
const { branchWithMerge, moveTarget, worktrees, rework, assertLanded, rows } = require('../test-support/approved-merge-commits-fixture.cjs');
const { campTempPrefix } = loadTs('src/main/campTempDir.ts');

const ENDINGS = {
  green: { testFile: PASS_TEST_FILE, row: 'approved-merge' },
  red: { testFile: RED_TEST, row: 'approved-merge-rebase' },
  conflict: { testFile: PASS_TEST_FILE, conflict: true, row: 'approved-merge-rebase' },
  superseded: { testFile: PASS_TEST_FILE, during: rework, row: 'approved-merge-superseded' }
};

test('no worktree left after green, red, conflict and superseded', async (t) => {
  for (const [ending, { testFile, conflict, during, row }] of Object.entries(ENDINGS)) {
    const repos = branchWithMerge(t, { testFile });
    const f = await floor(t, repos);
    if (conflict) moveTarget(repos, 'src/feature.txt', 'a different feature\n');
    else moveTarget(repos);
    const trees = worktrees(repos);
    f.answer('good');
    assert.equal(worktrees(repos), conflict ? trees : trees + 1, `${ending}: the scratch is open only while tests run`);
    during?.(f);
    await f.idle();
    assert.equal(rows(f, row).length, 1, ending);
    assert.equal(worktrees(repos), trees, ending);
  }
});

test('a leftover merge scratch of a dead pid is removed, a live one kept', async (t) => {
  const repos = branchWithMerge(t, { testFile: PASS_TEST_FILE });
  const f = await floor(t, repos);
  const start = moveTarget(repos);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-scratch-'));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmTree(root);
  });
  f.answer('good');
  const live = fs.readdirSync(root).filter((name) => name.startsWith(campTempPrefix('approved')));
  assert.equal(live.length, 1, 'the merge opened its scratch under the name the sweep knows');
  const dead = path.join(root, `${campTempPrefix('approved', { pid: spawnSync(process.execPath, ['-e', '']).pid, start: '1', pidns: null })}dead11`);
  fs.mkdirSync(dead);
  git('-C', repos.repo, 'worktree', 'add', '-q', '--detach', path.join(dead, 'wt'), TARGET);
  pruneApprovedScratch(root);
  assert.equal(fs.existsSync(dead), false);
  assert.equal(fs.existsSync(path.join(root, live[0])), true);
  await f.idle();
  assertLanded(f, repos, start);
});
