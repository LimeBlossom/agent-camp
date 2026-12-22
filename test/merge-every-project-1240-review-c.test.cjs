'use strict';

// Part 3 of 3 of merge-every-project-1240-review.test.cjs; the contract and shared fixture are in the first part and test-support/merge-every-project-1240-review-fixture.cjs.

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ID, sleep, git, commit, A, floor, nothingToMerge, accepted, heldText } = require('../test-support/merge-every-project-1240-review-fixture.cjs');

const B = 'w1/task-b';

// ---- control: the legacy WWR card runs the same flow today -------------------------------------------------------

test('T4-control legacy WWR card, typed branch: review -> accept -> ff-merged into master and closed', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.drive();
  await f.until(() => f.isDone(), 'the card to close');
  assert.equal(f.tip('master'), head);
});

// ---- T4: derived kind merges --------------------------------------------------------------------------------------

test('T4 ChillSeekersDemake card: main + w1/task-a one commit ahead is ff-merged and the card closes', async (t) => {
  const f = await floor(t, { typed: true });
  const head = f.head();
  const before = f.tip();
  assert.notEqual(head, before);
  await f.drive();
  await f.until(() => f.isDone(), 'the demake card to close');
  assert.equal(f.tip(), head, 'main fast-forwarded to the reviewed head');
  assert.doesNotMatch(String(f.card().result), /nothing to merge/i);
});

test('T4c done prose "branch all" is not a branch claim: the real branch still ff-merges (card 856)', async (t) => {
  const f = await floor(t, { doneBranches: ['all', A] });
  const head = f.head();
  await f.drive();
  await f.until(() => f.isDone(), 'the demake card to close');
  assert.equal(f.tip(), head);
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T5 demake card, done names an unmerged branch, no typed branch: merged or held, never closed "nothing to merge"', async (t) => {
  const f = await floor(t);
  const head = f.head();
  await f.drive();
  await f.settled(15000);
  nothingToMerge(f);
  const held = (await f.unmergedMails()).length > 0;
  assert.ok(f.onBase(head) || held, 'the branch is on main or the Boss was told it is held');
});

test('T6e after the project gets its base, a new done opens a new review, the accept merges, no second mail', async (t) => {
  const f = await floor(t, { entryBase: null });
  await f.drive();
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  const firstRc = f.reviewCards()[0].id;
  const head = f.head();
  f.writeProjects(f.entriesFor(f.repo, { base: 'main' }));
  f.done();
  await f.until(() => !!f.openReview() && f.openReview().id !== firstRc, 'a new review card');
  f.report(f.accept());
  await f.settled();
  await f.until(() => f.isDone() || f.onBase(head), 'the merge');
  assert.ok(f.onBase(head), 'the branch merged');
  assert.equal((await f.unmergedMails()).length, 1, 'still the one mail');
});

test('T6f same accept twice: one mail; head moved: a second mail; merged elsewhere: closes, no mail', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.equal((await f.unmergedMails()).length, 1);
  await f.reaccept();
  await f.settled(3000);
  assert.equal((await f.unmergedMails()).length, 1, 'same state, one mail');
  commit(f.wts[A], 'more.txt', 'more\n');
  await f.reaccept();
  await f.until(async () => (await f.unmergedMails()).length === 2, 'a changed head mails again');
  assert.equal((await f.unmergedMails()).length, 2, 'a changed head mails again');
  git('-C', f.repo, 'merge', '--ff-only', A);
  await f.reaccept();
  await f.until(() => f.closedNothing(), 'the close once the branch is on main');
  assert.equal((await f.unmergedMails()).length, 2, 'no mail for the close');
});

test('T6h accept on a card that is already done is a no-op: no mail, stays done', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  f.bossPatch({ status: 'done', result: 'closed by hand' });
  await f.until(() => f.isDone(), 'the Boss close');
  const before = (await f.unmergedMails()).length;
  const fields = () => JSON.stringify({ coverage: f.card().coverage, tokens: f.card().tokens, reviewPassed: f.card().reviewPassed });
  const was = fields();
  await f.reaccept();
  await f.settled(3000);
  assert.equal((await f.unmergedMails()).length, before);
  assert.ok(f.isDone());
  assert.equal(fields(), was, 'an accept on a closed card writes no coverage, tokens or reviewPassed');
});

test('T6k restart: the hold persists in tasks.json and the same accept after a restart mails nothing new', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.equal(f.unmergedKeys().length, 1, 'the hold is recorded on the card');
  const key = f.unmergedKeys()[0];
  await f.restart();
  assert.deepEqual(f.unmergedKeys(), [key]);
  await f.reaccept();
  await f.settled(3000);
  assert.equal((await f.unmergedMails()).length, 1, 'no duplicate mail after the restart');
  assert.ok(!f.isDone());
});

// ---- T7: closes that stay as today --------------------------------------------------------------------------------

test('T7a null-repo project (Studio), done names a branch: closes "nothing to merge" as today', async (t) => {
  const f = await floor(t, { project: 'Studio', entries: () => [{ name: 'Studio', repo: null }, { name: 'PokeCamp', repo: null }] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7b demake card whose done names no branch: closes "nothing to merge"', async (t) => {
  const f = await floor(t, { doneBranches: [] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7c demake branch already an ancestor of base: closes "nothing to merge", no mail', async (t) => {
  const f = await floor(t, { branches: [{ name: A, commits: 0 }] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

describe(`T7f done names A (ancestor) and B (not merged) -> held, body names B "not merged", A not listed; T7g same with B named first -> same hold, same dedupe key; T7h A ancestor, B not found in repo -> held naming B "not found"; T7i A and B both ancestors -> closes "nothing to merge", no mail`, () => {
  test('T7f done names A (ancestor) then B (not merged): held, B named "not merged", A not listed', async (t) => {
    const f = await floor(t, { branches: [{ name: A, commits: 0 }, { name: B, commits: 1 }] });
    await f.drive();
    assert.ok(!f.isDone());
    assert.equal((await f.unmergedMails()).length, 1);
    const text = f.bossText();
    assert.match(text, /w1\/task-b/);
    assert.match(text, /not merged/i);
    assert.doesNotMatch(text, /w1\/task-a/);
  });

  test('T7g done names B then A: same hold; reordering the claims gives the same dedupe key (one mail)', async (t) => {
    const mk = (order) => floor(t, { branches: [{ name: A, commits: 0 }, { name: B, commits: 1 }], doneBranches: order });
    const f1 = await mk([B, A]);
    await f1.drive();
    const f2 = await mk([A, B]);
    await f2.drive();
    for (const f of [f1, f2]) {
      assert.ok(!f.isDone());
      assert.equal((await f.unmergedMails()).length, 1);
      assert.match(f.bossText(), /w1\/task-b/);
      assert.doesNotMatch(f.bossText(), /w1\/task-a/);
    }
    const norm = (f) => f.unmergedKeys().map((k) => k.split(f.reviewCards()[0].id).join('RC'));
    assert.deepEqual(norm(f1), norm(f2), 'the key does not depend on the order the done names the branches');
  });

  test('T7h done names A (ancestor) and a branch not in the repo: held naming it "not found"', async (t) => {
    const f = await floor(t, { branches: [{ name: A, commits: 0 }], doneBranches: [A, 'w1/ghost'] });
    await f.drive();
    assert.ok(!f.isDone());
    assert.match(f.bossText(), /w1\/ghost/);
    assert.match(f.bossText(), /not found/i);
    assert.doesNotMatch(f.bossText(), /w1\/task-a/);
  });

  test('T7i done names A and B, both ancestors of base: closes "nothing to merge", no mail', async (t) => {
    const f = await floor(t, { branches: [{ name: A, commits: 0 }, { name: B, commits: 0 }] });
    await f.drive();
    await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
    assert.equal((await f.unmergedMails()).length, 0);
  });
});

test('T8a base edited between accept and replay: held "changed since review", target unchanged', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'branch', 'develop', 'main');
  f.writeProjects(f.entriesFor(f.repo, { base: 'develop' }));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.equal(f.tip('develop'), f.before);
  assert.match(heldText(f), /changed since review/i);
});

test('T8d repo path now a symlink to the same repo: the replay merges and closes, not held "changed since review"', async (t) => {
  const f = await accepted(t);
  const link = path.join(f.tmp, 'repo-link');
  fs.symlinkSync(f.repo, link);
  f.writeProjects(f.entriesFor(link));
  f.release();
  await f.until(() => f.isDone(), 'the replay to close the card');
  assert.equal(f.tip('main'), f.reviewed);
});

test('T8c project set to a null repo between accept and replay: held, nothing merged', async (t) => {
  const f = await accepted(t);
  f.writeProjects(f.entriesFor(null));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.match(heldText(f), /changed since review/i);
});

test('T8e unchanged config at replay: merges the reviewed head and closes', async (t) => {
  const f = await accepted(t);
  f.release();
  await f.until(() => f.isDone(), 'the replay to close the card');
  assert.equal(f.tip('main'), f.reviewed);
});

test('T8f branch moved after the accept: the unreviewed commit never reaches main', async (t) => {
  const f = await accepted(t);
  commit(f.wts[A], 'unreviewed.txt', 'not reviewed\n');
  const moved = f.head();
  assert.notEqual(moved, f.reviewed);
  f.release();
  await f.settled(15000);
  assert.ok(!f.onBase(moved), 'the unreviewed head is not on main');
  const main = f.tip('main');
  const mergedReviewed = main === f.reviewed;
  const reReviewed = !f.isDone() && !!f.openReview() && f.openReview().reviewOf.head === moved;
  assert.ok(mergedReviewed || reReviewed || (!f.isDone() && /moved since review/i.test(heldText(f))), 'main == reviewed head, a new review card for the moved head, or held "branch moved since review"');
});

// ---- T9: restart replay ------------------------------------------------------------------------------------------

test('T9-control legacy WWR pending reviewPassed already on master: a restarted hive closes, no new commit', async (t) => {
  const f = await accepted(t, { legacy: true });
  git('-C', f.repo, 'merge', '--ff-only', A);
  const tip = f.tip('master');
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the restarted replay to close the card');
  assert.equal(f.tip('master'), tip);
});

test('T9b replaying twice closes once: the Boss gets one done mail', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'merge', '--ff-only', A);
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the close');
  await f.settled(2000);
  // The held-done close files no Boss mail today (the legacy WWR path neither), so "closes once" is the one close row.
  const first = f.bossMails().length;
  const closes = async () => (await f.logs()).filter((r) => r.kind === 'review-held-done-closed' && r.id === ID).length;
  assert.equal(await closes(), 1, 'the card closed once');
  h.replayReviewedDone(ID);
  await h.resumeReviewWaits();
  await f.settled(2000);
  assert.equal(f.bossMails().length, first, 'no second done mail');
  assert.equal(await closes(), 1, 'no second close');
  assert.equal(f.tip('main'), f.reviewed);
});

test('T7f legacy Camp code card (also in projects.json) whose done names a branch merged then deleted: closes "nothing to merge", never held', async (t) => {
  const f = await floor(t, { project: 'PokeCamp', base: 'lime/local', doneBranches: ['w1/merged-then-deleted'] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7j legacy WWR card whose done names merged branch A and unmerged branch B: B replays into master and the card closes, never held', async (t) => {
  const f = await floor(t, { legacy: true, branches: [{ name: A, commits: 0 }, { name: B, commits: 1 }] });
  const head = f.head(B);
  await f.drive();
  await f.until(() => f.isDone(), 'the card to close');
  assert.equal(f.tip('master'), head);
  assert.equal((await f.unmergedMails()).length, 0);
});
