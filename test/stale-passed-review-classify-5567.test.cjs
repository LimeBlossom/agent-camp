'use strict';

// Card 5567: todo pool cards holding a passed review sat out of the pool for good (poolWorkError refuses
// reviewPassed). classifyPassedReview judges each against git and the card's steps: landed reviews close the card only
// when the review covered its last step, everything else is cleared back into the pool, and only a git error with the
// repo present leaves it for the next pass.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { TARGET, PRUNED_HEAD, gitRunner, campRepo } = require('../test-support/passed-review-5567.cjs');

const { classifyPassedReview, passedReviewSweep } = loadTs('src/main/stalePassedReview.ts');

const NOW = '2026-12-12T16:00:00Z';
const TWO_STEPS = [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }];

/** A waiting pool card with one step (tests: false), so a legacy review with no step is its last step's. */
function card(id, rp, extra = {}) {
  return { id, title: 'Card ' + id, status: 'todo', assignment: 'pool', project: 'PokeCamp', kind: 'code', tests: false, dependsOn: [], createdAt: NOW, updatedAt: NOW, reviewPassed: rp, ...extra };
}

/** On the implement step of [tests, implement]: the tests step finished with testsReady. */
const onImplement = (f) => ({ tests: undefined, steps: TWO_STEPS, testsReady: { branch: f.rp.branch, worktree: f.wt, head: f.base, then: 'handoff', uncovered: [], declaredAt: NOW } });
const onTests = () => ({ tests: undefined, steps: TWO_STEPS });

function ctx(f, { target = TARGET, repo = f.repo, workers = ['w1', 'w2'], off = [] } = {}) {
  return { targetFor: () => ({ repo, target }), knownPoolWorkers: () => new Set(workers), isOff: (id) => off.includes(id), isArchived: () => false };
}

test('a landed review on a one-step card closes it', (t) => {
  const f = campRepo(t);
  f.land();
  const v = classifyPassedReview(card('a', f.rp), gitRunner, ctx(f));
  assert.equal(v.verdict, 'landed');
  assert.equal(v.close, true);
});

test('a landed review stamped with the current, last step closes the card', (t) => {
  const f = campRepo(t);
  f.land();
  const v = classifyPassedReview(card('a', { ...f.rp, step: 2 }, onImplement(f)), gitRunner, ctx(f));
  assert.equal(v.verdict, 'landed');
  assert.equal(v.close, true);
});

test('a legacy landed review (no step) on a stepped card is cleared, not closed', (t) => {
  const f = campRepo(t);
  f.land();
  const v = classifyPassedReview(card('a', f.rp, onImplement(f)), gitRunner, ctx(f));
  assert.equal(v.verdict, 'landed');
  assert.equal(v.close, false);
});

test('a landed review from an earlier step, or on a step that is not last, does not close the card', (t) => {
  const f = campRepo(t);
  f.land();
  const earlier = classifyPassedReview(card('a', { ...f.rp, step: 1 }, onImplement(f)), gitRunner, ctx(f));
  assert.equal(earlier.close, false, 'rp.step 1, current step 2 of 2');
  const notLast = classifyPassedReview(card('b', { ...f.rp, step: 1 }, onTests()), gitRunner, ctx(f));
  assert.equal(notLast.close, false, 'rp.step 1 of 2 is still current');
});

test("landed is judged against the card's current target, not rp.target", (t) => {
  const f = campRepo(t);
  f.branchAtBase('camp/next');
  f.land(TARGET);
  const v = classifyPassedReview(card('a', f.rp), gitRunner, ctx(f, { target: 'camp/next' }));
  assert.equal(v.verdict, 'stale');
  assert.equal(v.close, false);
});

test('a review at the branch tip that never landed is stale; a moved-on branch is stale', (t) => {
  const f = campRepo(t);
  assert.equal(classifyPassedReview(card('a', f.rp), gitRunner, ctx(f)).verdict, 'stale');
  f.land();
  f.moveOn();
  assert.equal(classifyPassedReview(card('b', f.rp), gitRunner, ctx(f)).verdict, 'stale', 'branch carries unlanded work after the review');
});

test('a deleted branch is judged on rp.head alone', (t) => {
  const f = campRepo(t);
  f.land();
  f.deleteBranch();
  const v = classifyPassedReview(card('a', f.rp), gitRunner, ctx(f));
  assert.equal(v.verdict, 'landed');
  assert.equal(v.close, true);
});

test('a deleted branch whose head is gone, or a missing repo, is gone', (t) => {
  const f = campRepo(t);
  f.deleteBranch();
  assert.equal(classifyPassedReview(card('a', { ...f.rp, head: PRUNED_HEAD }), gitRunner, ctx(f)).verdict, 'gone');
  const missing = path.join(f.root, 'no-such-repo');
  assert.equal(fs.existsSync(missing), false);
  assert.equal(classifyPassedReview(card('b', { ...f.rp, repo: missing }), gitRunner, ctx(f, { repo: missing })).verdict, 'gone');
});

test('a branch reset to base after a review at an unlanded head is stale, not landed', (t) => {
  const f = campRepo(t);
  f.resetToBase();
  const v = classifyPassedReview(card('a', f.rp), gitRunner, ctx(f));
  assert.equal(v.verdict, 'stale');
  assert.equal(v.close, false);
});

test('a live branch whose reviewed head is unreadable does not close the card', (t) => {
  const f = campRepo(t);
  f.land();
  const v = classifyPassedReview(card('a', { ...f.rp, head: PRUNED_HEAD }), gitRunner, ctx(f));
  assert.equal(v.close, false);
});

test('a git command error with the repo present is unreadable', (t) => {
  const f = campRepo(t);
  const broken = () => { throw new Error('index.lock exists'); };
  assert.equal(classifyPassedReview(card('a', f.rp), broken, ctx(f)).verdict, 'unreadable');
});

test('the stale preferredAssignee goes only to a live known pool worker parsed from rp.worktree, and never overwrites', (t) => {
  const f = campRepo(t);
  assert.equal(classifyPassedReview(card('a', f.rp), gitRunner, ctx(f)).preferredAssignee, 'w1');
  assert.equal(classifyPassedReview(card('b', f.rp), gitRunner, ctx(f, { workers: ['w2'] })).preferredAssignee, undefined, 'removed agent');
  assert.equal(classifyPassedReview(card('c', f.rp), gitRunner, ctx(f, { off: ['w1'] })).preferredAssignee, undefined, 'agent off');
  assert.equal(classifyPassedReview(card('d', { ...f.rp, worktree: '' }), gitRunner, ctx(f)).preferredAssignee, undefined, 'unparseable path');
  const sweep = passedReviewSweep([card('e', f.rp, { preferredAssignee: 'w2' })], gitRunner, ctx(f));
  assert.equal(sweep.find((s) => s.id === 'e').patch.preferredAssignee, undefined, 'an existing preference stays');
});

test('the sweep patches only waiting pool cards and carries a compare-and-set snapshot', (t) => {
  const f = campRepo(t);
  f.land();
  const cards = [
    card('landed', f.rp),
    card('legacy', f.rp, onImplement(f)),
    card('assigned', f.rp, { assignee: 'w2' }),
    card('doing', f.rp, { status: 'doing', assignee: 'w2', claimId: 'c1' }),
    card('blocked', f.rp, { status: 'blocked' }),
    card('manual', f.rp, { assignment: undefined }),
    card('plain', undefined)
  ];
  const sweep = passedReviewSweep(cards, gitRunner, ctx(f));
  assert.deepEqual(sweep.map((s) => s.id).sort(), ['landed', 'legacy']);
  const landed = sweep.find((s) => s.id === 'landed');
  assert.equal(landed.patch.status, 'done');
  assert.ok('reviewPassed' in landed.patch && landed.patch.reviewPassed == null, 'reviewPassed cleared in the same write');
  assert.deepEqual(landed.patch.passedReviewCloseout, { repo: f.repo, worktree: f.wt, branch: f.rp.branch, target: TARGET, head: f.head });
  assert.match(String(landed.patch.notesAppend ?? landed.patch.notes ?? ''), /5567/);
  const legacy = sweep.find((s) => s.id === 'legacy');
  assert.equal(legacy.patch.status, undefined, 'not closed');
  assert.ok('reviewPassed' in legacy.patch && legacy.patch.reviewPassed == null);
  assert.equal(landed.expect.status, 'todo');
  assert.equal(landed.expect.assignee, undefined);
  assert.equal(landed.expect.claimId, undefined);
  assert.equal(landed.expect.updatedAt, NOW);
  assert.equal(landed.expect.reviewPassed, JSON.stringify(f.rp));
});

test('git errors leave the card out of the sweep', (t) => {
  const f = campRepo(t);
  const broken = () => { throw new Error('timeout'); };
  assert.deepEqual(passedReviewSweep([card('a', f.rp)], broken, ctx(f)).filter((s) => s.patch), []);
});
