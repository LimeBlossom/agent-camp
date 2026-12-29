'use strict';

// Card 658: a merge Lime approved lands after a Camp restart with no Boss action, and is never sent back to a worker as
// unfinished. The state table is docs/design/658-approved-merge-survives-restart.md; each test names its row.
// The restart and resume rows are in approved-merge-resume-658-restart.test.cjs.

const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { test, commit, floor, git, makeRepos, planTaskMessage, put } = require('../test-support/approved-merge-fixture.cjs');
const { tipOf, rows, passedAt, reviewerOf, restart, startupSweeps } = require('../test-support/approved-merge-resume-fixture.cjs');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

// ---- Approve: the reviewer's accept is the merge review ----

test('approve on an accepted head merges without a merge review', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await floor(t, repos, { card: { reviewPassed: passedAt(repos, tip) } });
  const reviewer = reviewerOf();
  f.hive.setMergeReviewer(reviewer);
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(f.get().status, 'done');
  assert.deepEqual(reviewer.calls, [], 'no review was started');
  assert.equal(rows(f, 'approved-merge-review-wait').length, 0);
  assert.equal(rows(f, 'auto-merge-review-skipped')[0]?.reason, 'the reviewer accepted this head');
});

test('approve on a rebase of the accepted head, same patches... merges without a merge review', async (t) => {
  const repos = makeRepos(t);
  const accepted = tipOf(repos);
  git('-C', repos.wt, 'commit', '--amend', '-qm', 'same patch, new message');
  const tip = tipOf(repos);
  assert.notEqual(tip, accepted);
  const f = await floor(t, repos, { card: { reviewPassed: passedAt(repos, accepted) } });
  const reviewer = reviewerOf();
  f.hive.setMergeReviewer(reviewer);
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.deepEqual(reviewer.calls, []);
});

test('an unresolved blocking finding... still stops an accepted head', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await floor(t, repos, { card: { reviewPassed: passedAt(repos, tip) } });
  f.hive.setMergeReviewer(reviewerOf({ [tip]: { state: 'blocking', blocking: ['data loss'] } }));
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
});

test('a blocking writing finding... still stops an accepted head', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { reviewPassed: passedAt(repos, tipOf(repos)) } });
  f.hive.setMergeReviewer(reviewerOf({}, { writing: ['player text not approved'] }));
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.equal(rows(f, 'auto-merge-review-skipped').length, 0);
  assert.equal(rows(f, 'approved-merge-review-wait').length, 0, 'the finding decides it, not a second review');
});

test('an accept of a head that was sent back since... does not stand in for the review', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await floor(t, repos, { card: { reviewPassed: passedAt(repos, tip), sentBackHead: { head: tip, at: '2026-11-12T01:00:00Z', by: 'god-1' } } });
  const reviewer = reviewerOf();
  f.hive.setMergeReviewer(reviewer);
  const before = f.head();
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.deepEqual(reviewer.calls, [tip], 'the merge review runs');
});

// ---- Approve: the game-writing gate on an accepted head ----

const WORDING = 'A thawing puzzle';
const CITE = 'Inspired by: Celeste, the chapter subtitle';

/** The real reviewer over the fixture repo; no model review may run on an accepted head. */
function writingReviewer(repos) {
  let stored = {};
  return new MergeReviewer({
    repos: () => [repos.repo], enabled: () => true, now: () => 1,
    git: (cwd, args) => git('-C', cwd, ...args),
    runReview: async () => { throw new Error('a model review ran on an accepted head'); },
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = s; }
  });
}

const bossAnswers = (f, playerTextAnswer) => {
  const plan = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: f.hive.tasks().tasks, now: new Date().toISOString(), body: { id: 'c', playerTextAnswer } });
  assert.equal(plan.ok, true, plan.reason);
  f.hive.patchTask('c', plan.patch);
  return f.hive.sweepPlayerTextHolds();
};

/** An accepted head of a game repo whose last commit adds `text` as player text; `card` gets the tip. */
async function wordingFloor(t, text, message, card = () => ({})) {
  const repos = makeRepos(t, { name: 'GravityTactics' });
  const file = 'Core/View/FloatingWordLabels.cs';
  put(repos.wt, file, `var label = "${text}";\n`);
  git('-C', repos.wt, 'add', file);
  git('-C', repos.wt, 'commit', '-qm', message);
  const tip = tipOf(repos);
  const f = await floor(t, repos, { card: { reviewPassed: passedAt(repos, tip), ...card(tip) } });
  f.hive.setMergeReviewer(writingReviewer(repos));
  return { f, repos, tip, before: f.head() };
}
const loadKey = (tip) => `none:${tip.slice(0, 7)}`;
const mergeAsks = (f) => f.get().humanQA.filter((e) => !e.q.startsWith('PLAYER TEXT:')).length;
const openAsks = (f) => f.get().humanQA.filter((e) => !e.a && !e.dismissedAt).length;

test('approve on an accepted head that adds only an exempt label merges', async (t) => {
  const { f, tip } = await wordingFloor(t, 'New Game', 'add the menu label');
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(f.get().status, 'done');
});

test('approve on an accepted head that still has wording Lime cut... does not merge', async (t) => {
  const { f, before } = await wordingFloor(t, WORDING, CITE, () => ({ playerTextCut: [WORDING] }));
  f.answer('good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.notEqual(f.get().status, 'done');
  assert.equal(rows(f, 'approved-merge-review-blocked').length, 1);
  assert.match(String(f.get().brief), /Lime cut «A thawing puzzle»/, 'the worker is told what to remove');
});

test('unrequested wording on an approved head... is asked once, and a keep lands the merge', async (t) => {
  const { f, tip, before } = await wordingFloor(t, WORDING, CITE, (head) => ({ writingLoadAccepted: [loadKey(head)] }));
  f.answer('good');
  f.hive.resumeApprovedMerges();
  await f.idle();
  assert.equal(f.head(), before, 'held for the answer');
  assert.equal(f.bossMail().filter((m) => m.body.includes(WORDING) && m.body.includes('playerTextAnswer')).length, 1, 'the Boss is asked once');
  assert.ok(f.get().approveAction, 'the approval stays on the card');
  await bossAnswers(f, 'keep');
  f.hive.resumeApprovedMerges();
  await f.idle();
  assert.equal(f.head(), tip);
  assert.equal(openAsks(f), 0, 'Lime is not asked about the merge again');
});

test('a cut on an approved head... sends the card back and nothing resumes the merge', async (t) => {
  const { f, before } = await wordingFloor(t, WORDING, CITE, (head) => ({ writingLoadAccepted: [loadKey(head)] }));
  f.answer('good');
  await f.idle();
  await bossAnswers(f, 'cut');
  f.hive.resumeApprovedMerges();
  await f.idle();
  assert.equal(f.head(), before);
  assert.deepEqual(f.get().playerTextCut, [WORDING]);
  assert.equal(f.get().approveAction, undefined);
  assert.equal(f.get().sendBacks, 1);
});

test('an unverified skill load holds an approved merge... for the Boss across a restart, and the accept lands it', async (t) => {
  const { f, repos, tip, before } = await wordingFloor(t, WORDING, CITE, () => ({ playerTextApproved: [WORDING] }));
  f.answer('good');
  await f.idle();
  assert.deepEqual(f.get().writingLoadHold?.keys, [loadKey(tip)]);
  assert.ok(f.bossMail().some((m) => /writingLoadAccept/.test(m.body)), 'the Boss is told how to accept');
  assert.equal(rows(f, 'review-wait-routed').length, 0);

  const g = await restart(f, repos, writingReviewer(repos));
  await startupSweeps(g);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(g.head(), before, 'still held after the restart');
  const plan = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: g.hive.tasks().tasks, now: new Date().toISOString(), body: { id: 'c', writingLoadAccept: true } });
  assert.equal(plan.ok, true, plan.reason);
  g.hive.patchTask('c', plan.patch);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(g.head(), tip);
  assert.equal(mergeAsks(g), 1);
});

// ---- Restart: the startup sweeps leave the card to the harness ----
