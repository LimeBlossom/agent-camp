'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { resolveGateConflict, asyncGit } = loadTs('src/main/gateConflict.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/fix';
const OK = 'Both kept.\nVERDICT: {"ok": true, "why": "keeps both"}';

const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

// The reviewer prompt carries three diffs; a user's diff.noprefix / diff.mnemonicPrefix must not change their headers: they are pinned to --no-prefix.
for (const [key, value] of [['diff.noprefix', 'false'], ['diff.mnemonicPrefix', 'true']]) {
  test('reviewer diffs carry unprefixed --- / +++ headers under ' + key, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-prefix-'));
    t.after(() => rmTree(tmp));
    const repo = path.join(tmp, 'camp');
    const wt = path.join(tmp, 'wt');
    git('init', '-q', '-b', TARGET, repo);
    commit(repo, 'app.txt', 'a\nb\nc\n');
    git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
    commit(wt, 'app.txt', 'a\nbranch\nc\n');
    commit(repo, 'app.txt', 'a\ntarget\nc\n');
    git('-C', repo, 'config', key, value);
    const base = git('-C', repo, 'rev-parse', TARGET);
    const original = git('-C', repo, 'rev-parse', BRANCH);
    let reviewPrompt = '';
    const agent = async (request) => {
      if (request.role === 'resolver') {
        fs.writeFileSync(path.join(request.cwd, 'app.txt'), 'a\nbranch+target\nc\n');
        return { ok: true, text: 'done' };
      }
      reviewPrompt = request.prompt;
      return { ok: true, text: OK };
    };
    const out = await resolveGateConflict({ repo, target: TARGET, branch: BRANCH, base, original }, { git: asyncGit, agent, now: Date.now });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.match(reviewPrompt, /^--- app\.txt$/m);
    assert.match(reviewPrompt, /^\+\+\+ app\.txt$/m);
    assert.doesNotMatch(reviewPrompt, /^(---|\+\+\+) [a-z]\/app\.txt$/m);
  });
}
