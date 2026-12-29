'use strict';

// Card 604: a head rebased after the merge review, with the same patches, is the reviewed head; it was refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const BRANCH = 'oshawott/rebased';

const g = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

function commitFile(cwd, name, message, body = name) {
  fs.writeFileSync(path.join(cwd, name), body);
  g(cwd, 'add', name);
  g(cwd, 'commit', '-qm', message);
  return g(cwd, 'rev-parse', 'HEAD');
}

// repo: master checked out; wt: a linked worktree on BRANCH, one commit ahead of master.
function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-fetch-head-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  g(tmp, 'init', '-q', '-b', 'master', repo);
  commitFile(repo, 'base.txt', 'base');
  const wt = path.join(tmp, 'wt');
  g(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
  const head = commitFile(wt, 'fix.txt', 'Fix charger');
  return { repo, wt, head };
}

const merge = (f, extra) => evaluateAndExecuteFfMerge({ repo: f.repo, kind: 'other', target: 'master', branch: BRANCH, text: GREEN, worktree: f.wt, ...extra });

// The reviewed commit, then the target moves and the branch is rebased onto it.
function rebasedFixture(t) {
  const f = fixture(t);
  commitFile(f.repo, 'other.txt', 'Another card');
  g(f.wt, 'rebase', '-q', 'master');
  return { ...f, rebased: g(f.wt, 'rev-parse', 'HEAD') };
}

test('a rebased head with the same patches as the reviewed head merges as the reviewed head', (t) => {
  const f = rebasedFixture(t);
  const out = merge(f, { expectedHead: f.head });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(g(f.repo, 'rev-parse', 'master'), f.rebased);
});

test('a rebased head that gained unreviewed work is still refused', (t) => {
  const f = rebasedFixture(t);
  commitFile(f.wt, 'extra.txt', 'Unreviewed');
  const before = g(f.repo, 'rev-parse', 'master');
  const out = merge(f, { expectedHead: f.head });
  assert.equal(out.refused, true, JSON.stringify(out));
  assert.match(out.reason, /moved after the merge review/);
  assert.equal(g(f.repo, 'rev-parse', 'master'), before);
});

// The fetched branch tip is on the target while the worktree HEAD holds the rebased commit: the worktree is detached
// after its rebase and the branch ref sits at the old base.
function tipOnTargetFixture(t) {
  const f = fixture(t);
  const base = g(f.repo, 'rev-parse', 'master');
  commitFile(f.repo, 'other.txt', 'Another card');
  g(f.wt, 'checkout', '-q', '--detach');
  g(f.wt, 'rebase', '-q', 'master');
  g(f.repo, 'branch', '-f', BRANCH, base);
  return { ...f, rebased: g(f.wt, 'rev-parse', 'HEAD') };
}

test('a tip on the target does not hide a rebased worktree head with the reviewed patches', (t) => {
  const f = tipOnTargetFixture(t);
  const out = merge(f, { expectedHead: f.head });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(g(f.repo, 'rev-parse', 'master'), f.rebased);
});

test('a tip on the target is still refused when the worktree head holds unreviewed work', (t) => {
  const f = tipOnTargetFixture(t);
  commitFile(f.wt, 'extra.txt', 'Unreviewed');
  const before = g(f.repo, 'rev-parse', 'master');
  const out = merge(f, { expectedHead: f.head });
  assert.equal(out.refused, true, JSON.stringify(out));
  assert.match(out.reason, /already integrated/);
  assert.equal(g(f.repo, 'rev-parse', 'master'), before);
});
