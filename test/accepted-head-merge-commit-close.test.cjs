'use strict';

// Card camp-landed-check-merge-commits: an accepted branch that had the target merged into it landed under another hash
// and its card stayed open (043533-712: head 8b72249e53 plus merge 2f3069e13a; 014008-708: 0d526b4b8 plus d79af548b9).

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CARD, git, floor, addCommit, floorOpen } = require('../test-support/accepted-review-5582-fixture.cjs');

const BRANCH = `tepig/${CARD}`;

function commit(repo, name, text) {
  fs.writeFileSync(path.join(repo, name), text);
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', name);
}

/** A merged card with a finding and a fix commit on the branch, the target moved on. */
async function branchWithFix(t) {
  const f = await floor(t);
  floorOpen(f);
  f.hive.campSuiteRunner = async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' });
  const fix = addCommit(f.repo, BRANCH, 'finding-fix.txt');
  const finding = `${f.tip.slice(0, 9)}#1`;
  f.hive.writeTasks([{
    ...f.card(), assignee: 'tepig', steps: [{ title: 'implement', kind: 'code' }], stepsDone: [], branch: BRANCH,
    merges: [{ sha: f.tip, repo: f.repo, target: 'lime/local' }], coverage: [{ step: 1, evidence: 'the diff' }],
    mergeReview: { findings: [{ id: finding, text: 'fix the thing' }] }
  }]);
  commit(f.repo, 'other.txt', 'other\n');
  return { ...f, fix, finding };
}

/** The same with the moved target merged into the branch. `handEdit` puts a change of its own into that merge commit. */
async function branchWithTargetMerge(t, { handEdit } = {}) {
  const f = await branchWithFix(t);
  git(f.repo, 'checkout', '-q', BRANCH);
  git(f.repo, 'merge', '-q', '--no-ff', '--no-commit', 'lime/local');
  if (handEdit) commit(f.repo, 'by-hand.txt', 'by hand\n');
  else git(f.repo, 'commit', '-qm', 'merge lime/local');
  const head = git(f.repo, 'rev-parse', 'HEAD').trim();
  git(f.repo, 'checkout', '-q', 'lime/local');
  return { ...f, head };
}

/** The accept of `head` is on the card and settles the finding: what closes the card unless the head is unlanded. */
function acceptAndSettle(f, head) {
  f.hive.patchTask(CARD, { reviewHistory: [{ round: 1, verdict: 'accept', head, repo: f.repo, branch: BRANCH, target: 'lime/local', by: 'sprig' }] });
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
}

/** Lands the fix on the target under another hash. */
const land = (f) => git(f.repo, 'cherry-pick', f.fix);

test('an accepted head with a clean merge of the target, landed under another hash, closes the card', async (t) => {
  const f = await branchWithTargetMerge(t);
  land(f);
  acceptAndSettle(f, f.head);
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

/** The fix is merged to the target, the target moves, and the branch merges it back: the head's only commit outside the
 *  target is that merge, so `git cherry` lists nothing. */
function mergeOnlyHead(f, { handEdit } = {}) {
  git(f.repo, 'merge', '-q', '--no-ff', '-m', 'land fix', f.fix);
  commit(f.repo, 'after.txt', 'after\n');
  git(f.repo, 'checkout', '-q', BRANCH);
  git(f.repo, 'reset', '-q', '--hard', f.fix);
  git(f.repo, 'merge', '-q', '--no-ff', '--no-commit', 'lime/local');
  if (handEdit) commit(f.repo, 'by-hand.txt', 'by hand\n');
  else git(f.repo, 'commit', '-qm', 'merge lime/local');
  const head = git(f.repo, 'rev-parse', 'HEAD').trim();
  git(f.repo, 'checkout', '-q', 'lime/local');
  assert.equal(git(f.repo, 'cherry', 'lime/local', head).trim(), '');
  return head;
}

test('a head whose only commit outside the target is a clean merge of it closes the card', async (t) => {
  const f = await branchWithTargetMerge(t);
  acceptAndSettle(f, mergeOnlyHead(f));
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('a merge-only head whose merge holds a hand-made change is held', async (t) => {
  const f = await branchWithTargetMerge(t);
  acceptAndSettle(f, mergeOnlyHead(f, { handEdit: true }));
  assert.notEqual(f.card().status, 'done');
});

test('a head with a merge commit and one patch missing from the target is held', async (t) => {
  const f = await branchWithTargetMerge(t);
  land(f);
  git(f.repo, 'checkout', '-q', BRANCH);
  commit(f.repo, 'missing.txt', 'missing\n');
  const head = git(f.repo, 'rev-parse', 'HEAD').trim();
  git(f.repo, 'checkout', '-q', 'lime/local');
  acceptAndSettle(f, head);
  assert.notEqual(f.card().status, 'done');
});

test('a merge commit holding a hand-made change the target lacks is held', async (t) => {
  const f = await branchWithTargetMerge(t, { handEdit: true });
  land(f);
  acceptAndSettle(f, f.head);
  assert.notEqual(f.card().status, 'done');
});

test('a target that moved on elsewhere after the landing still counts the head as landed', async (t) => {
  const f = await branchWithTargetMerge(t);
  land(f);
  commit(f.repo, 'other.txt', 'rewritten later\n');
  acceptAndSettle(f, f.head);
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

// A merge head asks only what is on the target now: rewritten lines read as missing, and a held card costs one look.
test('a head with a merge commit whose landed lines were rewritten on the target is held', async (t) => {
  const f = await branchWithTargetMerge(t);
  land(f);
  commit(f.repo, 'finding-fix.txt', 'rewritten later\n');
  acceptAndSettle(f, f.head);
  assert.notEqual(f.card().status, 'done');
});

test('a pick made after the branch merged the target, then reverted there, is held', async (t) => {
  const f = await branchWithTargetMerge(t);
  land(f);
  git(f.repo, 'revert', '--no-edit', 'HEAD');
  assert.match(git(f.repo, 'cherry', 'lime/local', f.head), /^- /m);
  acceptAndSettle(f, f.head);
  assert.notEqual(f.card().status, 'done');
});

test('a rebased landing does not excuse a hand-made change in a merge commit', async (t) => {
  const f = await branchWithTargetMerge(t, { handEdit: true });
  // The same author, date and subject on the target, another patch.
  land(f);
  commit(f.repo, 'context.txt', 'context\n');
  git(f.repo, 'reset', '-q', '--soft', 'HEAD~1');
  git(f.repo, 'commit', '-q', '--amend', '--no-edit');
  acceptAndSettle(f, f.head);
  assert.notEqual(f.card().status, 'done');
});

/** The fix is picked onto the moved target first, then the branch merges the target: the pick is in the head, so
 *  `git cherry target head` no longer sees it as a twin of the fix. */
async function pickedThenMergedBack(t, { drift, missing, revert } = {}) {
  const f = await branchWithTargetMerge(t);
  git(f.repo, 'checkout', '-q', BRANCH);
  git(f.repo, 'reset', '-q', '--hard', f.fix);
  if (missing) commit(f.repo, 'second-fix.txt', 'second\n');
  git(f.repo, 'checkout', '-q', 'lime/local');
  land(f);
  if (drift) {
    git(f.repo, 'commit', '-q', '--amend', '--no-edit', '--allow-empty');
    commit(f.repo, 'context.txt', 'context\n');
    git(f.repo, 'reset', '-q', '--soft', 'HEAD~1');
    git(f.repo, 'commit', '-q', '--amend', '--no-edit');
  }
  if (revert === 'before') git(f.repo, 'revert', '--no-edit', 'HEAD');
  const picked = git(f.repo, 'rev-parse', 'HEAD').trim();
  git(f.repo, 'checkout', '-q', BRANCH);
  git(f.repo, 'merge', '-q', '--no-edit', 'lime/local');
  const head = git(f.repo, 'rev-parse', 'HEAD').trim();
  git(f.repo, 'checkout', '-q', 'lime/local');
  if (revert === 'after') git(f.repo, 'revert', '--no-edit', picked);
  return { ...f, head };
}

for (const [name, opts, done] of [
  ['a fix picked onto the target and then merged back into the branch closes the card', {}, true],
  ['a picked fix with another patch, merged back into the branch, closes the card', { drift: true }, true],
  ['a merged-back pick does not excuse a second change that is missing', { missing: true }, false],
  ['a merged-back pick with another patch does not excuse a missing change', { drift: true, missing: true }, false],
  ['a pick reverted on the target before the branch merged it is held', { revert: 'before' }, false],
  ['a pick reverted on the target after the branch merged it is held', { revert: 'after' }, false],
  ['a pick with another patch, reverted before the branch merged it, is held', { drift: true, revert: 'before' }, false],
  ['a pick with another patch, reverted after the branch merged it, is held', { drift: true, revert: 'after' }, false],
]) {
  test(name, async (t) => {
    const f = await pickedThenMergedBack(t, opts);
    acceptAndSettle(f, f.head);
    assert.equal(f.card().status === 'done', done, JSON.stringify(f.card()));
  });
}

/** Every way to pick the fix, revert the pick and pick it again, with the branch merging the target at each point. */
const ORDERS = [['pick'], ['pick', 'revert'], ['pick', 'revert', 'pick']]
  .flatMap((ops) => Array.from({ length: ops.length + 1 }, (_, at) => [...ops.slice(0, at), 'merge-back', ...ops.slice(at)]));

/** Runs the steps in order; the accepted head is the branch's own tip at the end. */
async function inOrder(t, steps, { drift }) {
  const f = await branchWithFix(t);
  let picks = 0, picked;
  for (const step of steps) {
    if (step === 'merge-back') {
      git(f.repo, 'checkout', '-q', BRANCH);
      git(f.repo, 'merge', '-q', '--no-ff', '--no-edit', 'lime/local');
      git(f.repo, 'checkout', '-q', 'lime/local');
    } else if (step === 'revert') {
      git(f.repo, 'revert', '--no-edit', picked);
    } else {
      // A second pick needs its own commit even within the same second as the first.
      commit(f.repo, `before-pick-${++picks}.txt`, 'x\n');
      land(f);
      if (drift) {
        fs.writeFileSync(path.join(f.repo, `with-pick-${picks}.txt`), 'x\n');
        git(f.repo, 'add', `with-pick-${picks}.txt`);
        git(f.repo, 'commit', '-q', '--amend', '--no-edit');
      }
      picked = git(f.repo, 'rev-parse', 'HEAD').trim();
    }
  }
  return { ...f, head: git(f.repo, 'rev-parse', BRANCH).trim() };
}

test('in every order of pick, revert and merge-back the card closes only when the target holds the change', async (t) => {
  for (const drift of [false, true]) {
    for (const steps of ORDERS) {
      const name = `${drift ? 'another patch: ' : ''}${steps.join(', ')}`;
      await t.test(name, async (t) => {
        const f = await inOrder(t, steps, { drift });
        const onTarget = git(f.repo, 'ls-tree', '--name-only', 'lime/local', 'finding-fix.txt').trim() !== '';
        acceptAndSettle(f, f.head);
        assert.equal(f.card().status === 'done', onTarget, JSON.stringify(f.card()));
      });
    }
  }
});
