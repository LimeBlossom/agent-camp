'use strict';

// Camp's git calls must never resolve the bare name lime/local, which is
// ambiguous when a remote named lime has a remote-tracking ref refs/remotes/lime/local.
// Static: no Camp source passes the bare literal to git; only INTEGRATION_BRANCH names it
// (and that value is always expanded to refs/heads/<name> or used with git switch).
// Runtime: git switch of the bare name in the ambiguous repo still lands on the local branch.
// git switch cannot take a full ref, so it keeps the bare name; git prints an ambiguity warning there
// but the local branch wins (asserted below).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');

const SRC_DIR = path.join(__dirname, '..', 'src', 'main');
// INTEGRATION_BRANCH moved from harnessFfMerge.ts to harnessFfMergeRepo.ts (same one line, same allowance).
const ALLOWED = new Set(['harnessFfMergeRepo.ts']);
const BARE = "'lime/local'";

test('no Camp main source passes the bare lime/local literal outside INTEGRATION_BRANCH', () => {
  const offenders = [];
  for (const file of fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.ts'))) {
    const lines = fs.readFileSync(path.join(SRC_DIR, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!line.includes(BARE)) return;
      if (ALLOWED.has(file) && /INTEGRATION_BRANCH/.test(line)) return;
      offenders.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], 'bare lime/local literal found; use refs/heads/lime/local');
});

test('git switch of the bare name in a repo with a same-named remote-tracking ref lands on the local branch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-switch-ambig-'));
  try {
    const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
    const repo = path.join(tmp, 'repo');
    git('init', '-q', '-b', 'main', repo);
    const commitFile = (name) => {
      fs.writeFileSync(path.join(repo, name), name);
      git('-C', repo, 'add', name);
      git('-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', name);
    };
    commitFile('a.txt');
    git('-C', repo, 'branch', 'lime/local');
    git('-C', repo, 'remote', 'add', 'lime', tmp);
    git('-C', repo, 'update-ref', 'refs/remotes/lime/local', 'main');
    git('-C', repo, 'checkout', '-q', '-b', 'other');
    const res = git('-C', repo, 'switch', 'lime/local');
    assert.equal(res.status, 0, res.stderr);
    assert.equal(git('-C', repo, 'symbolic-ref', '-q', 'HEAD').stdout.trim(), 'refs/heads/lime/local');
  } finally {
    rmTree(tmp);
  }
});
