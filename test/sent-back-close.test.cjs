'use strict';

// Card task-20261224032902-765: an accept that was already running when the Boss sent a merged card back settled its
// findings and closed it, so the fix list was lost (card 692, 2026-12-23 19:33 CST).

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CARD, git, addCommit, BRANCH, FIX_LIST, mergedCard, rows, openReview, route, accept, sendBack, assertStillSentBack } = require('../test-support/sent-back-fixture.cjs');
const { test, makeRepos, floor } = require('../test-support/approved-merge-fixture.cjs');

test('an accept of the sent-back head neither closes the card nor settles its findings', async (t) => {
  const f = await mergedCard(t);
  const rc = openReview(f, f.tip);
  await sendBack(f);
  assert.equal(f.card().sentBackHead?.head, f.tip);
  await accept(f, rc, f.tip);
  assertStillSentBack(f);
  assert.equal(f.card().reviewVerdicts?.[f.finding], undefined, 'the stale accept settled the finding');
});

test('no harness route closes a sent-back card, whoever recorded the verdicts', async (t) => {
  const f = await mergedCard(t);
  await sendBack(f);
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  f.hive.closeAfterMerge('harness', f.card(), true, false);
  f.hive.patchTask(CARD, { reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: f.tip } });
  assert.equal(f.hive.closeReplayedReviewDone(CARD, f.tip, 'lime/local', true), 'refused');
  assertStillSentBack(f);
  assert.ok(rows(f, 'close-refused-sent-back').length > 0);
});

test('the same card closes after a newer head is accepted and merged', async (t) => {
  const f = await mergedCard(t);
  await sendBack(f);
  const fixed = addCommit(f.repo, BRANCH, 'finding-fix.txt');
  f.hive.patchTask(CARD, { status: 'doing' });
  await accept(f, openReview(f, fixed), fixed);
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()) + rows(f, 'close-refused-sent-back').join());
});

// Review send-back 1: the head Lime sent back for missing evidence is one the card already held, and the PASS lets it back.
test('an evidence-only send-back closes once a newer visual PASS covers its head', async (t) => {
  const f = await mergedCard(t);
  const at = '2026-12-01T00:00:00.000Z';
  f.hive.writeTasks([{ ...f.card(), sentBackHead: { head: f.tip, at, by: 'lime', evidenceOnly: true, known: [f.tip] } }]);
  const image = path.join(f.hive.root(), 'review.png');
  fs.writeFileSync(image, 'png');
  const imageSha256 = require('node:crypto').createHash('sha256').update('png').digest('hex');
  f.hive.patchTask(CARD, { visualVerdict: { verdict: 'PASS', by: 'snivy', head: f.tip, imagePath: image, imageSha256, at: '2026-12-02T00:00:00.000Z', question: 'Does it read?' } });
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()) + rows(f, 'close-refused-sent-back').join());
});

/** The merged card once its branch is gone: no testsReady, approveAction or open review names a head. */
const headless = (f, over = {}) => f.hive.writeTasks([{ ...f.card(), branch: 'tepig/deleted', ...over }]);

test('a send-back that finds no work head marks the last merge, so the card stays open', async (t) => {
  const f = await mergedCard(t);
  headless(f);
  await sendBack(f);
  assert.equal(f.card().sentBackHead?.head, f.tip, JSON.stringify(f.card()));
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  assert.equal(f.card().status, 'todo', JSON.stringify(f.card()));
});

test('a pool re-queue on a send-back keeps the card open for an earlier piece that landed rewritten', async (t) => {
  const f = await mergedCard(t);
  // h1 (the fixture tip) lands cherry-picked; the fix-forward h2 starts from the target and does not contain h1.
  git(f.repo, 'checkout', '-q', '-B', 'lime/local', `${f.tip}~1`);
  addCommit(f.repo, 'lime/local', 'other');
  git(f.repo, 'cherry-pick', f.tip);
  const landed = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'branch', '-q', '-f', BRANCH, 'lime/local');
  addCommit(f.repo, BRANCH, 'forward');
  const h2 = git(f.repo, 'rev-parse', BRANCH);
  git(f.repo, 'checkout', '-q', 'lime/local');
  f.hive.writeTasks([{ ...f.card(), assignment: 'pool', merges: [{ sha: landed, source: f.tip, repo: f.repo, target: 'lime/local' }] }]);
  await sendBack(f);
  assert.equal(f.card().assignee, '', 'the send-back did not re-queue the card');
  assert.equal(f.card().sentBackHead?.head, h2, JSON.stringify(f.card()));
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  assertStillSentBack(f);
  assert.ok(rows(f, 'close-refused-sent-back').length, 'no close-refused-sent-back row');
});

test("the Boss's todo patch on a done card with no work head marks the last merge", async (t) => {
  const f = await mergedCard(t);
  headless(f, { status: 'done' });
  await route(f, f.hive.registry().godId, 'reopen.json', { to: 'harness', act: 'task-patch', body: { id: CARD, status: 'todo', notesAppend: FIX_LIST } });
  assert.equal(f.card().sentBackHead?.head, f.tip, JSON.stringify(f.card()));
});

test("Lime's rejection on a card with no work head marks the last merge", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const head = 'a'.repeat(40);
  // An ask with no approveAction is a merge ask by its wording alone, and names no head.
  const q = '**Merge the feature?** Reply **good** to merge.';
  f.hive.writeTasks([{ ...f.get(), humanQA: [{ q, askedAt: '2026-11-12T00:00:00Z' }], approveAction: undefined, testsReady: undefined, branch: undefined, merges: [{ sha: head, repo: repos.repo, target: 'lime/local' }] }]);
  f.answer('No', q);
  await f.idle();
  assert.equal(f.get().sentBackHead?.head, head, JSON.stringify(f.get()));
});

// The answer is routed after the send-back is stored, so the re-queue saves the caller's own copy of it a second time.
test("Lime's rejection keeps the known heads through the re-queue that saves it again", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { assignment: 'pool' } });
  f.hive.writeTasks([...f.hive.tasks().tasks, { id: 'other', title: 'Other', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-22T09:00:00.000Z' }]);
  const head = f.get().approveAction.head;
  f.answer("That was bad, and this card doesn't say which model worked on it");
  await f.idle();
  assert.ok(f.get().sentBackHead?.known?.includes(head), JSON.stringify(f.get()));
});

test('a merged card with no send-back closes when its last verdict lands', async (t) => {
  const f = await mergedCard(t);
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test("Lime's approve of a fix newer than the send-back closes the card", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  // The order it happens in: sent back at the base while no ask was open, then the ask for the fix.
  const ask = f.get().approveAction;
  f.hive.writeTasks([{ ...f.get(), approveAction: undefined }]);
  f.hive.writeTasks([{ ...f.get(), sentBackHead: { head: repos.base, at: '2026-12-01T00:00:00.000Z', by: 'god' } }]);
  f.hive.writeTasks([{ ...f.get(), approveAction: ask }]);
  f.answer('good');
  await f.idle();
  assert.equal(f.get().status, 'done', JSON.stringify(f.get()));
});

test('the Boss still closes a sent-back card with their own done', async (t) => {
  const f = await mergedCard(t);
  await sendBack(f);
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  await route(f, f.hive.registry().godId, 'done.json', { to: 'harness', act: 'task-patch', body: { id: CARD, status: 'done', result: 'closing by hand' } });
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});
