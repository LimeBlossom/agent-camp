'use strict';

// Lime's rule: no AI co-author trailer in any repo. The harness ff-merge refuses a branch whose commits carry one,
// naming the commit, and leaves the target ref alone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const run = (...args) =>
  spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
const git = (...args) => {
  const r = run(...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const BRANCH = 'gardevoir/ai-trailer-fix';

function repoWithTrailerCommit(t, message) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-ai-trailer-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'gt');
  git('init', '-q', '-b', 'master', repo);
  fs.writeFileSync(path.join(repo, 'gt.txt'), 'gt');
  git('-C', repo, 'add', 'gt.txt');
  git('-C', repo, 'commit', '-qm', 'base');
  git('-C', repo, 'switch', '-q', '-c', BRANCH);
  fs.writeFileSync(path.join(repo, 'fix.txt'), 'fix');
  git('-C', repo, 'add', 'fix.txt');
  const msgFile = path.join(tmp, 'msg.txt');
  fs.writeFileSync(msgFile, message);
  git('-C', repo, 'commit', '-q', '-F', msgFile);
  return { repo, sha: git('-C', repo, 'rev-parse', 'HEAD'), master: git('-C', repo, 'rev-parse', 'master') };
}

test('ff-merge refuses a branch whose commit carries a Claude co-author trailer, naming the commit', (t) => {
  const { repo, sha, master } = repoWithTrailerCommit(t, 'Fix charger\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\n');
  const out = evaluateAndExecuteFfMerge({ repo, kind: 'GT', branch: BRANCH, text: GREEN, worktree: repo });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.refused, true, JSON.stringify(out));
  assert.match(out.reason, new RegExp(sha.slice(0, 8)));
  assert.match(out.reason, /Co-Authored-By: Claude Sonnet 5\.5/);
  assert.equal(git('-C', repo, 'rev-parse', 'master'), master);
});
