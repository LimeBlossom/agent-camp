'use strict';

// Tip rebinding in evaluateAndExecuteFfMerge: a fetched tip already on the target, with the worktree HEAD ahead of it,
// is rebound to the reviewed worktree head (reviewedAhead). defaultGit maps a signal kill and a spawn error to status 1.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { evaluateAndExecuteFfMerge, defaultGit } = loadTs('src/main/harnessFfMerge.ts');

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const BRANCH = 'gardevoir/reviewed-head';
const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

const sh = (args, cwd) => {
  const r = spawnSync('git', [...IDENTITY, ...args], { encoding: 'utf8', cwd });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const g = (cwd, ...args) => sh(['-C', cwd, ...args]);

function commitFile(cwd, name, message) {
  fs.writeFileSync(path.join(cwd, name), name);
  g(cwd, 'add', name);
  g(cwd, 'commit', '-qm', message);
}

// repo: master at base, BRANCH fast-forwarded into master, so the branch ref is already on the target.
// wt: a separate clone whose HEAD is detached one commit past BRANCH (the reviewed worktree head).
function reviewedAheadFixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-rebind-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'gt');
  sh(['init', '-q', '-b', 'master', repo]);
  commitFile(repo, 'gt.txt', 'base');
  g(repo, 'switch', '-q', '-c', BRANCH);
  commitFile(repo, 'fix.txt', 'Fix charger');
  g(repo, 'switch', '-q', 'master');
  g(repo, 'merge', '-q', '--ff-only', BRANCH);
  const wt = path.join(tmp, 'wt');
  sh(['clone', '-q', '-b', BRANCH, repo, wt]);
  g(wt, 'switch', '-q', '--detach');
  commitFile(wt, 'review.txt', 'Review fix');
  return { repo, wt, head: g(wt, 'rev-parse', 'HEAD'), master: g(repo, 'rev-parse', 'master') };
}

test('a stale branch ref on the target rebinds the tip to the reviewed worktree head', (t) => {
  const { repo, wt, head, master } = reviewedAheadFixture(t);
  const out = evaluateAndExecuteFfMerge({ repo, kind: 'GT', branch: BRANCH, text: GREEN, worktree: wt, expectedHead: head });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.refused, undefined, JSON.stringify(out));
  assert.ok(out.pendingSuite, JSON.stringify(out));
  assert.equal(out.pendingSuite.candidate, head);
  assert.equal(out.pendingSuite.base, master);
  assert.equal(out.pendingSuite.worktree, wt);
  assert.equal(g(repo, 'rev-parse', 'master'), master);
});

test('a worktree head ahead of the target without a matching expectedHead is refused and nothing moves', (t) => {
  const { repo, wt, head, master } = reviewedAheadFixture(t);
  const out = evaluateAndExecuteFfMerge({ repo, kind: 'GT', branch: BRANCH, text: GREEN, worktree: wt });
  assert.equal(out.refused, true, JSON.stringify(out));
  assert.match(out.reason, /is ahead of master/);
  assert.match(out.reason, new RegExp(head.slice(0, 8)));
  assert.equal(out.pendingSuite, undefined);
  assert.equal(g(repo, 'rev-parse', 'master'), master);
});

test('defaultGit reports a signal-killed git as status 1 with the signal in stderr', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-git-signal-'));
  t.after(() => rmTree(tmp));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    const res = defaultGit(tmp, ['status']);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, 'git killed by SIGTERM');
  } finally {
    process.env.PATH = oldPath;
  }
});

test('defaultGit reports a git that is not on PATH as a failed run that says so', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-git-enoent-'));
  t.after(() => rmTree(tmp));
  const empty = path.join(tmp, 'empty');
  fs.mkdirSync(empty);
  const oldPath = process.env.PATH;
  process.env.PATH = empty;
  try {
    const res = defaultGit(tmp, ['status']);
    // Behind the host fence the fence's own exec reports it (127); inside a jail, which has no fence, the spawn does.
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /ENOENT|git: No such file or directory/);
  } finally {
    process.env.PATH = oldPath;
  }
});
