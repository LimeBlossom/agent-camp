'use strict';



const test = require('node:test');
const assert = require('node:assert/strict');
const { git, commit, DEMAKE, A, floor, nothingToMerge, accepted, heldText } = require('../test-support/merge-every-project-1240-review-fixture.cjs');

test('T4b-control legacy WWR branch that conflicts with master: nothing merged, a rebase request, card open', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  commit(f.repo, 'src/w1-task-a-0.txt', 'master wrote the same file\n');
  const before = f.tip('master');
  await f.drive();
  await f.settled();
  assert.equal(f.tip('master'), before);
  assert.ok(!f.isDone());
  assert.match(await f.rebaseSignal(), /rebase|rebuild on top/i);
});

test('T6c project with no base: held, the mail says to add a base', async (t) => {
  const f = await floor(t, { entryBase: null });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  assert.match(f.bossText(), /base/i);
  assert.match(f.bossText(), new RegExp(A));
});

test('T6i Boss sets done directly on a held card: done, triage cleared, no further unmerged mail', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.ok(f.card().bossTriage, 'the hold sets bossTriage');
  assert.deepEqual([f.card().status, f.card().handedOff?.by], ['todo', 'w1'], 'the held card parks and frees its worker');
  f.bossPatch({ status: 'done', result: 'Boss closed it by hand' });
  await f.until(() => f.isDone(), 'the Boss close');
  assert.ok(!f.card().bossTriage);
  assert.equal((await f.unmergedMails()).length, 1);
});

test('T6g reviewer send-back on a card with an unmerged claimed branch: rework path, no unmerged mail', async (t) => {
  const f = await floor(t, { pin: true });
  await f.driveToReview();
  f.report(f.sendBack());
  await f.until(() => (f.card().reviewHistory || []).length === 1, 'the send-back recorded');
  await f.settled();
  assert.equal((await f.unmergedMails()).length, 0);
  assert.ok(!f.isDone());
});

test('T7d non-code card (research) with a registered project and a branch claim: closes "nothing to merge"', async (t) => {
  const f = await floor(t, { kind: 'research' });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7e claude-config fenced PokeCamp card with a branch claim: closes "nothing to merge", never the backstop', async (t) => {
  const f = await floor(t, { project: 'PokeCamp', base: 'main', fence: ['~/.claude/rules/x.md'] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T8-control legacy WWR card: accept with the replay held, then the replay merges master and closes', async (t) => {
  const f = await accepted(t, { legacy: true });
  assert.equal(f.tip('master'), f.before, 'held: nothing merged yet');
  f.release();
  await f.until(() => f.isDone(), 'the replay to close the card');
  assert.equal(f.tip('master'), f.reviewed);
});

test('T8d projects.json entry removed between accept and replay: held, nothing merged', async (t) => {
  const f = await accepted(t);
  f.writeProjects(f.entriesFor(f.repo).filter((e) => e.name !== DEMAKE));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.match(heldText(f), /changed since review/i);
});

test('T8g branch deleted after the accept: held "branch gone since review", main unchanged', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'worktree', 'remove', '--force', f.wts[A]);
  git('-C', f.repo, 'branch', '-D', A);
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.match(heldText(f), /gone since review/i);
});

test('T9a pending reviewPassed already on main: a restarted hive closes once, no new commit, no hold', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'merge', '--ff-only', A);
  const tip = f.tip('main');
  assert.equal(tip, f.reviewed);
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the restarted replay to close the card');
  assert.equal(f.tip('main'), tip, 'no new commit on main');
  assert.equal((await f.unmergedMails()).length, 0);
  assert.doesNotMatch(heldText(f), /changed since|moved since|gone since/i);
});
