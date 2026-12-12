'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergePreflight } = loadTs('src/main/mergePreflight.ts');
const { merge } = loadTs('src/main/campTools.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (dir, rel, text) => {
  put(dir, rel, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function setupAmbiguousRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-target-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'a.txt', 'a');
  // Create a tag with the same short name `lime/local` at the initial commit so bare `lime/local` is ambiguous.
  git('-C', repo, 'tag', 'lime/local');
  commit(repo, 'b.txt', 'b');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'refs/heads/lime/local');
  commit(wt, 'c.txt', 'c');
  return { repo, wt };
}

test('merge_preflight and merge accept refs/heads/lime/local when lime/local is ambiguous', (t) => {
  const { repo, wt } = setupAmbiguousRepo(t);
  const pre = mergePreflight({ repo, worktree: wt, branch: 'feat', target: 'refs/heads/lime/local', skipTests: true });
  assert.equal(pre.verdict, 'pass', JSON.stringify(pre));

  const res = merge({ repo, worktree: wt, branch: 'feat', target: 'refs/heads/lime/local' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'fast-forward');
  const headSha = git('-C', repo, 'rev-parse', 'refs/heads/lime/local^{commit}').trim();
  const featSha = git('-C', wt, 'rev-parse', 'HEAD^{commit}').trim();
  assert.equal(headSha, featSha);
});

test('merge_preflight and merge resolve short name lime/local to refs/heads/lime/local even when ambiguous', (t) => {
  const { repo, wt } = setupAmbiguousRepo(t);
  const pre = mergePreflight({ repo, worktree: wt, branch: 'feat', target: 'lime/local', skipTests: true });
  assert.equal(pre.verdict, 'pass', JSON.stringify(pre));

  const res = merge({ repo, worktree: wt, branch: 'feat', target: 'lime/local' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'fast-forward');
  const headSha = git('-C', repo, 'rev-parse', 'refs/heads/lime/local^{commit}').trim();
  const featSha = git('-C', wt, 'rev-parse', 'HEAD^{commit}').trim();
  assert.equal(headSha, featSha);
});
