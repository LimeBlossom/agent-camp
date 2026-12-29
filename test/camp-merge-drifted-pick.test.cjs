'use strict';

require('../test-support/fixture-identity.cjs');

// Card camp-landed-check-merge-commits: a pick whose context lines moved gets another patch id, so the merge tool reported
// "Merge not verified" for work it had just landed (task-20261222155619-712, commit 842a0a7348).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergeBranch } = loadTs('src/main/campTools.ts');

const git = (repo, ...args) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir, file, text) => {
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
};
const lines = (changed = {}) => Array.from({ length: 9 }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';

/** The branch changes line 5 and the target line 3, inside its context: the pick applies, under another patch id. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-drift-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(repo);
  fs.mkdirSync(outboxDir);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'shared.txt', lines());
  git(root, 'clone', '-q', repo, wt);
  git(wt, 'checkout', '-q', '-b', 'mine');
  commit(wt, 'shared.txt', lines({ 5: 'mine' }));
  commit(wt, 'second.txt', 'second\n');
  commit(repo, 'shared.txt', lines({ 3: 'theirs' }));
  return { repo, wt, outboxDir };
}

const merge = (f) => mergeBranch({ repo: f.repo, worktree: f.wt, branch: 'mine', target: 'main', cardId: 'card-x', outboxDir: f.outboxDir, brokerPush: true });
const queued = (f) => fs.readdirSync(f.outboxDir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(f.outboxDir, n), 'utf8')));

test('a pick whose context lines differ is reported as landed, pushed and recorded', (t) => {
  const f = fixture(t);
  const res = merge(f);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.mode, 'cherry-pick');
  assert.match(git(f.repo, 'cherry', 'main', git(f.wt, 'rev-parse', 'HEAD')), /^\+ /m, 'the patch ids do differ');
  assert.equal(res.push, 'queued');
  assert.ok(queued(f).some((m) => m.body?.mergesAppend?.sha === res.newHead), 'the landed sha is recorded on the card');
});

test('a commit dropped after the picks is still reported, beside a pick whose context differs', (t) => {
  const f = fixture(t);
  // Drops the last pick as soon as it is made.
  const hook = path.join(f.repo, '.git', 'hooks', 'post-commit');
  fs.writeFileSync(hook, '#!/bin/sh\nif [ "$(git log -1 --format=%s)" = second.txt ]; then git reset -q --hard HEAD~1; fi\n', { mode: 0o755 });
  const res = merge(f);
  assert.equal(res.ok, false);
  assert.match(res.error, /Merge not verified/);
  assert.equal(queued(f).length, 0);
});
