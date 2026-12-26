'use strict';

// The branch moves both approved-merge-own-merge files make after a head was approved or reviewed.

const { BRANCH, TARGET, commit, git, put } = require('./approved-merge-fixture.cjs');
const { tipOf } = require('./approved-merge-resume-fixture.cjs');

const YES_AT = '2026-12-11T12:00:00.000Z';
const headOf = (repos) => git('-C', repos.repo, 'rev-parse', TARGET);

/** The moved target merged into the branch and nothing else. */
function cleanMerge(repos, moved = 'moved.txt') {
  commit(repos.repo, moved, 'target moved\n');
  git('-C', repos.wt, 'merge', '-q', '--no-edit', TARGET);
}
/** The same merge, with `change` committed inside it. */
function mergeWith(repos, change, moved = 'moved.txt') {
  commit(repos.repo, moved, 'target moved\n');
  git('-C', repos.wt, 'merge', '-q', '--no-commit', '--no-ff', TARGET);
  change();
  git('-C', repos.wt, 'add', '-A');
  git('-C', repos.wt, 'commit', '-qm', 'merge the target');
}
const ownMerge = (repos, moved) => mergeWith(repos, () => put(repos.wt, 'src/in-the-merge.txt', 'not seen\n'), moved);
const rebase = (repos) => { commit(repos.repo, 'moved.txt', 'target moved\n'); git('-C', repos.wt, 'rebase', '-q', TARGET); };

/** The gate's record that it resolved the tip's conflict from `original`. */
const gateRecord = (repos, original) => ({
  resolved: tipOf(repos), original, base: headOf(repos), target: TARGET, branch: BRANCH, files: ['src/in-the-merge.txt'], verdict: { ok: true, why: 'fine' }, resolvedAt: YES_AT
});

module.exports = { YES_AT, headOf, cleanMerge, mergeWith, ownMerge, rebase, gateRecord };
