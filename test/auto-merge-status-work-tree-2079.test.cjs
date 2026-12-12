'use strict';

// Card task-20261206105426-2079: the auto-merge declined "git status failed: fatal: this operation must be run in a
// work tree" while a hand merge of the same branch worked. The decline never said which directory it ran in,. The test flips core.bare
// on the main tree, the one state that gives that exact message.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};

function makeRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-status-wt-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const wt = path.join(tmp, 'worktree');
  git('init', '-q', '-b', 'master', repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git('-C', repo, 'add', 'a.txt');
  git('-C', repo, 'commit', '-qm', 'a');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'w/x', wt, 'master');
  fs.writeFileSync(path.join(wt, 'b.txt'), 'b');
  git('-C', wt, 'add', 'b.txt');
  git('-C', wt, 'commit', '-qm', 'b');
  return { repo, wt };
}

const run = (repo, wt) => evaluateAndExecuteFfMerge({
  repo, branch: 'w/x', kind: 'GT', text: 'done\nPassed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31', worktree: wt, dryRun: true
});

test('a main tree whose core.bare flipped declines naming the directory it ran git status in', (t) => {
  const { repo, wt } = makeRepo(t);
  git('-C', repo, 'config', 'core.bare', 'true');
  const out = run(repo, wt);
  assert.equal(out.cause, 'status', JSON.stringify(out));
  assert.ok(out.reason.includes(repo), 'reason names the directory: ' + out.reason);
  assert.match(out.reason, /core\.bare/);
});
