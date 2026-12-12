'use strict';

// Card 2232 rework: the mergeBranch push-failure ASK ME must pass askLime's own validation and reach the outbox.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { mergeBranch, validateAskLimeQuestion } = loadTs('src/main/campTools.ts');

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir, file) => {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
};

test('a merge whose push fails files an ASK ME in the outbox and reports no askError', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-ask-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'main');
  const remote = path.join(root, 'remote.git');
  const other = path.join(root, 'other');
  const wt = path.join(root, 'wt');
  const hiveRoot = path.join(root, 'hive');
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(hiveRoot);
  fs.mkdirSync(outboxDir);
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  spawnSync('git', ['clone', '-q', repo, wt]);
  git(wt, 'checkout', '-q', '-b', 'feature');
  commit(wt, 'b.txt');
  spawnSync('git', ['clone', '-q', remote, other]);
  commit(other, 'd.txt');
  git(other, 'push', '-q', 'origin', 'main'); // the remote moves, so the push is rejected

  const res = mergeBranch({ repo, worktree: wt, branch: 'feature', target: 'main', cardId: 'card-x', hiveRoot, outboxDir });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.push, 'failed');
  assert.equal(res.askError, undefined, res.askError);
  const asks = fs.readdirSync(outboxDir).filter((f) => /-ask-card-x\.json$/.test(f));
  assert.equal(asks.length, 1, 'one ASK ME file is written: ' + fs.readdirSync(outboxDir));
  const body = JSON.parse(fs.readFileSync(path.join(outboxDir, asks[0]), 'utf8'));
  assert.ok(JSON.stringify(body).includes(res.pushError.split('\n')[0].slice(0, 20)), 'the ASK ME carries the push error');
});

test('the push-failure question opens with a bold sentence', () => {
  assert.equal(validateAskLimeQuestion('**Camp merged abc but the push failed; was it pushed?**\n\nbody').valid, true);
});
