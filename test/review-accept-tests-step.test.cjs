'use strict';

// A review accept on a card still at its tests step (testsReady.then "implement", checkpoint unsettled) never closes
// or merges it: card 1247 closed "nothing to merge" with its implementation still todo!(). Typed branch or none.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const ID = 'card-tests-step';
const RC = 'review-of-tests-step';
const BRANCH = 'w1/tests-step';
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};

/** A repo whose branch tip is the tests-only commit the worker declared in testsReady. */
function repoAtTestsHead(home) {
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git('-C', repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git('-C', repo, 'add', 'a.txt');
  git('-C', repo, 'commit', '-qm', 'base');
  git('-C', repo, 'checkout', '-qb', BRANCH);
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'test', 'x.test.cjs'), 'fails');
  git('-C', repo, 'add', 'test/x.test.cjs');
  git('-C', repo, 'commit', '-qm', 'failing tests');
  return { repo, head: git('-C', repo, 'rev-parse', 'HEAD') };
}

async function setup(t, { typed, checkpoint } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-accept-tests-step-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'sprig', name: 'Sprig', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  const { repo, head } = repoAtTestsHead(home);
  const card = {
    id: ID, title: 'Implement the camera', assignee: 'w1', status: 'doing', project: 'WWR', kind: 'code',
    steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }],
    testsReady: { branch: BRANCH, worktree: repo, head, then: 'implement', declaredAt: '2026-12-13T18:36:03.459Z' },
    ...(typed ? { branch: BRANCH } : {}),
    ...(checkpoint ? { testsCheckpoint: { state: 'done', askedAt: '2026-12-13T18:37:00.000Z', resolvedAt: '2026-12-13T18:37:00.000Z' } } : {}),
    dependsOn: [], createdAt: '2026-12-13T18:12:58.000Z'
  };
  const reviewOf = { card: ID, round: 1, findings: [], ...(typed ? { repo, branch: BRANCH, head, worktree: repo, target: 'lime/local' } : {}) };
  const rc = { id: RC, title: 'Review ' + ID, assignee: 'sprig', status: 'doing', project: 'WWR', reviewOf, dependsOn: [], createdAt: '2026-12-13T18:36:05.120Z' };
  hive.writeTasks([card, rc]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const get = (id) => (hive.readLedger() ?? []).find((x) => x.id === id);
  const log = () => {
    hive.flushWritesSync();
    const f = path.join(home, 'hive', 'log.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const accept = () => hive.reviewAccept(get(ID), get(RC), { card: ID, head: typed ? head : undefined, verdict: 'accept', coverage: [{ step: 1, evidence: 'test/x.test.cjs' }, { step: 2, evidence: 'test/x.test.cjs' }] }, 'sprig');
  const replayed = () => fs.existsSync(path.join(outbox, 'review-accepted-' + ID + '.json'));
  return { hive, home, repo, head, get, log, accept, replayed };
}

function assertHeldAtTestsStep(f) {
  const card = f.get(ID);
  assert.notEqual(card.status, 'done', 'the accept must not close a card still at its tests step');
  assert.equal(card.reviewPassed, undefined, 'no reviewPassed at the tests head, so no restart replays a merge');
  assert.equal(f.replayed(), false, 'no accepted done is replayed into the merge path');
  assert.equal(card.review, undefined, 'the review is cleared so the card is not stuck in review');
  assert.equal(card.assignee, 'w1', 'the card stays with its worker for the implement step');
  assert.ok(f.log().some((e) => e.kind === 'review-accept-refused-tests-step' && e.id === ID), 'the refusal is logged');
  assert.equal(f.log().some((e) => e.kind === 'review-closed' && e.id === ID), false);
}

test('an accept on a tests-step card with no typed branch does not close it (the 1247 path)', async (t) => {
  const f = await setup(t, { typed: false });
  f.accept();
  assertHeldAtTestsStep(f);
});

test('an accept on a tests-step card with a typed branch does not merge the tests head', async (t) => {
  const f = await setup(t, { typed: true });
  f.accept();
  assertHeldAtTestsStep(f);
  assert.equal(git('-C', f.repo, 'rev-parse', 'lime/local') === f.head, false, 'the failing tests never reach the target');
});

test('no review card opens on a card still at its tests step, whatever path asks', async (t) => {
  const f = await setup(t, {});
  assert.equal(f.hive.openReviewCard(ID, { done: { from: 'w1', subject: ID + ' done', body: '' } }), undefined);
  assert.equal(f.hive.openReviewCard(ID, { repo: f.repo, branch: BRANCH, head: f.head, target: 'lime/local' }), undefined);
  assert.equal(f.get(ID).review, undefined);
  assert.equal(f.hive.readLedger().filter((x) => x.reviewOf?.card === ID && x.id !== RC).length, 0, 'no new review card');
  assert.ok(f.log().some((e) => e.kind === 'review-open-refused-tests-step' && e.id === ID));
});

test('a restart replay never merges a tests-step card that carries reviewPassed', async (t) => {
  const f = await setup(t, { typed: true });
  f.hive.patchTask(ID, { reviewPassed: { repo: f.repo, worktree: f.repo, branch: BRANCH, target: 'lime/local', head: f.head, step: 2 }, review: { by: 'sprig' } });
  f.hive.replayReviewedDone(ID);
  assert.equal(f.replayed(), false, 'replayReviewedDone writes no done for a card still at its tests step');
  assert.equal(f.get(ID).reviewPassed, undefined, 'the stale reviewPassed is dropped so the next restart does not retry');
  assert.ok(f.log().some((e) => e.kind === 'review-accept-refused-tests-step' && e.id === ID));
});

test('once the checkpoint settled, an accept with no branch still closes the card (unchanged)', async (t) => {
  const f = await setup(t, { typed: false, checkpoint: true });
  f.accept();
  assert.equal(f.get(ID).status, 'done');
});

test('card 868: a done at a head past the tests head is not held by the unsettled checkpoint', async (t) => {
  const f = await setup(t, { typed: true });
  fs.writeFileSync(path.join(f.repo, 'impl.txt'), 'impl');
  git('-C', f.repo, 'add', 'impl.txt');
  git('-C', f.repo, 'commit', '-qm', 'implement');
  const later = git('-C', f.repo, 'rev-parse', 'HEAD');
  f.hive.openReviewCard(ID, { repo: f.repo, branch: BRANCH, head: later, target: 'lime/local', done: { from: 'w1', subject: ID + ' done', body: '' } });
  assert.equal(f.log().some((e) => e.kind === 'review-open-refused-tests-step' && e.id === ID), false, 'no tests-step refusal at an implement head');
  f.hive.patchTask(ID, { reviewPassed: { repo: f.repo, worktree: f.repo, branch: BRANCH, target: 'lime/local', head: later, step: 2 }, review: { by: 'sprig' } });
  f.hive.replayReviewedDone(ID);
  assert.equal(f.log().some((e) => e.kind === 'review-accept-refused-tests-step' && e.id === ID), false, 'replay is not refused at an implement head');
});

test('card 868: head null and testsReady head gone, replay is not held at the tests step', async (t) => {
  const f = await setup(t, { typed: true });
  git('-C', f.repo, 'checkout', '-q', BRANCH);
  fs.writeFileSync(path.join(f.repo, 'impl.txt'), 'x');
  git('-C', f.repo, 'add', '.');
  git('-C', f.repo, 'commit', '-qm', 'implement');
  git('-C', f.repo, 'reset', '-q', '--hard', 'lime/local');
  fs.writeFileSync(path.join(f.repo, 'impl2.txt'), 'y');
  git('-C', f.repo, 'add', '.');
  git('-C', f.repo, 'commit', '-qm', 'rewritten implement');
  git('-C', f.repo, 'checkout', '-q', 'lime/local');
  f.hive.patchTask(ID, { reviewPassed: { repo: f.repo, worktree: f.repo, branch: BRANCH, target: 'lime/local', step: 2 }, review: { by: 'sprig' } });
  f.hive.replayReviewedDone(ID);
  assert.equal(f.log().some((e) => e.kind === 'review-accept-refused-tests-step' && e.id === ID), false, 'not refused');
  assert.equal(f.replayed(), true, 'the done is replayed into the merge path');
  assert.ok(f.get(ID).review, 'the review is kept');
});

test('an untyped accept on a card whose branch has implement commits past testsReady.head is not held at the tests step', async (t) => {
  const f = await setup(t, { typed: false });
  fs.writeFileSync(path.join(f.repo, 'impl.txt'), 'x');
  git('-C', f.repo, 'add', '.');
  git('-C', f.repo, 'commit', '-qm', 'implement');
  f.accept();
  assert.equal(f.log().some((e) => e.kind === 'review-accept-refused-tests-step' && e.id === ID), false, 'not refused as at the tests step');
});


// Card 797: only implement commits past the tests head release the tests-step hold; sha inequality or an unresolved tip does not.
function rebaseTestsOnly(f) {
  git('-C', f.repo, 'checkout', '-q', 'lime/local');
  fs.writeFileSync(path.join(f.repo, 'b.txt'), 'base moved');
  git('-C', f.repo, 'add', 'b.txt');
  git('-C', f.repo, 'commit', '-qm', 'base moves');
  git('-C', f.repo, 'checkout', '-q', BRANCH);
  git('-C', f.repo, 'rebase', '-q', 'lime/local');
  const rebased = git('-C', f.repo, 'rev-parse', 'HEAD');
  assert.notEqual(rebased, f.head, 'the rebase moved the tests head');
  return rebased;
}

test('card 797: replay with the testsReady worktree unresolvable stays held at the tests step', async (t) => {
  const f = await setup(t, { typed: true });
  const gone = path.join(f.home, 'gone-worktree');
  const card = f.get(ID);
  f.hive.patchTask(ID, { testsReady: { ...card.testsReady, worktree: gone }, reviewPassed: { repo: gone, worktree: gone, branch: BRANCH, target: 'lime/local', step: 2 }, review: { by: 'sprig' } });
  f.hive.replayReviewedDone(ID);
  assert.equal(f.replayed(), false, 'no done replays into the merge path on an unresolved tip');
  assert.equal(f.get(ID).reviewPassed, undefined);
  assert.notEqual(f.get(ID).status, 'done');
  const row = f.log().find((e) => e.kind === 'review-accept-refused-tests-step' && e.id === ID);
  assert.equal(row?.reason, 'tip-unresolved', 'the hold names why');
});

test('card 797: an untyped accept on a rebased tests-only branch is held at the tests step', async (t) => {
  const f = await setup(t, { typed: false });
  rebaseTestsOnly(f);
  f.accept();
  assertHeldAtTestsStep(f);
});

function amendTestsOnly(f) {
  fs.writeFileSync(path.join(f.repo, 'test', 'x.test.cjs'), 'fails harder');
  git('-C', f.repo, 'add', '.');
  git('-C', f.repo, 'commit', '-q', '--amend', '-m', 'failing tests, amended');
}

test('card 797: an untyped accept on an amended tests-only head is held', async (t) => {
  const f = await setup(t, { typed: false });
  amendTestsOnly(f);
  f.accept();
  assertHeldAtTestsStep(f);
});

test('card 797: a replay at an amended tests-only head is held', async (t) => {
  const f = await setup(t, { typed: false });
  amendTestsOnly(f);
  f.hive.patchTask(ID, { reviewPassed: { repo: f.repo, worktree: f.repo, branch: BRANCH, target: 'lime/local', step: 2 }, review: { by: 'sprig' } });
  f.hive.replayReviewedDone(ID);
  assert.equal(f.replayed(), false, 'the amended tests head does not replay into a merge');
  assert.equal(f.get(ID).reviewPassed, undefined);
  assert.equal(f.log().find((e) => e.kind === 'review-accept-refused-tests-step' && e.id === ID)?.reason, 'tests-only-past-head');
});

test('card 797: implement commits on a rebased branch open the review and the replay reaches the merge path', async (t) => {
  const f = await setup(t, { typed: false });
  rebaseTestsOnly(f);
  fs.writeFileSync(path.join(f.repo, 'impl.txt'), 'impl');
  git('-C', f.repo, 'add', 'impl.txt');
  git('-C', f.repo, 'commit', '-qm', 'implement');
  f.hive.patchTask(ID, { review: undefined });
  const opened = f.hive.openReviewCard(ID, { done: { from: 'w1', subject: ID + ' done', body: '' } });
  assert.ok(opened, 'a review card opens at the implement head');
  assert.ok(f.get(ID).review, 'the card is in review');
  f.hive.patchTask(ID, { reviewPassed: { repo: f.repo, worktree: f.repo, branch: BRANCH, target: 'lime/local', step: 2 }, review: { by: 'sprig' } });
  f.hive.replayReviewedDone(ID);
  assert.equal(f.replayed(), true, 'the accepted done is replayed into the merge path');
  assert.ok(f.get(ID).reviewPassed, 'reviewPassed is kept for the merge');
});
