'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * The gate rebases a reviewed branch onto a moved target. When the target changed lines next to the branch's own, every
 * patch id changes though the work did not, and the review and symptom check read as stale after the gate had passed it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { cardReviewPassedAtTip } = loadTs('src/main/harnessFfMerge.ts');

const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
const withLines = (over) => LINES.map((l, i) => over[i + 1] ?? l).join('\n') + '\n';

/** main moved a line inside the branch's context, then the branch was rebased onto it. */
function rebased(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-clean-rebase-'));
  t.after(() => rmTree(dir));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  const put = (over, msg) => { fs.writeFileSync(path.join(dir, 'a.txt'), withLines(over)); git('add', 'a.txt'); git('commit', '-qm', msg); };
  git('init', '-q', '-b', 'main');
  put({}, 'base');
  git('checkout', '-q', '-b', 'w1/fix-1');
  put({ 6: 'the fix' }, 'fix');
  const judged = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  put({ 4: 'main moved' }, 'main moves');
  git('checkout', '-q', 'w1/fix-1');
  git('rebase', '-q', 'main');
  const card = { id: 'fix-1', project: 'PokeCamp', branch: 'w1/fix-1', reviewPassed: { repo: dir, worktree: dir, branch: 'w1/fix-1', target: 'main', head: judged, step: 1 } };
  const passed = () => cardReviewPassedAtTip(card, { repos: { Camp: dir }, bases: { Camp: 'main' } });
  return { put, git, passed };
}

test('a review holds across a rebase that only changed the lines around the work', (t) => {
  assert.equal(rebased(t).passed(), true);
});

test('a review does not cover an edit made after the rebase', (t) => {
  const r = rebased(t);
  r.put({ 4: 'main moved', 6: 'the fix', 9: 'unreviewed' }, 'more');
  assert.equal(r.passed(), false);
});

test('a review does not cover a rebase whose result was edited', (t) => {
  const r = rebased(t);
  r.git('reset', '-q', '--soft', 'main');
  r.put({ 4: 'main moved', 6: 'another fix' }, 'fix');
  assert.equal(r.passed(), false);
});

test('a review does not cover a branch reset to the target', (t) => {
  const r = rebased(t);
  r.git('reset', '-q', '--hard', 'main');
  assert.equal(r.passed(), false);
});
