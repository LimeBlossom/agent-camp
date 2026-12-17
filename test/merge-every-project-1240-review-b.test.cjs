'use strict';

// Part 2 of 3 of merge-every-project-1240-review.test.cjs; the contract and shared fixture are in the first part and test-support/merge-every-project-1240-review-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { git, commit, DEMAKE, A, floor, nothingToMerge, accepted, heldText } = require('../test-support/merge-every-project-1240-review-fixture.cjs');

test('T4b ChillSeekersDemake branch that conflicts with main: nothing merged, a rebase request, card open', async (t) => {
  const f = await floor(t, { typed: true });
  commit(f.repo, 'src/w1-task-a-0.txt', 'main wrote the same file\n');
  const before = f.tip();
  await f.drive();
  await f.settled(15000);
  assert.equal(f.tip(), before, 'main is untouched');
  assert.ok(!f.isDone(), 'the card is not closed');
  assert.match(await f.rebaseSignal(), /rebase|rebuild on top/i, 'the worker is asked to rebase');
});

test('T4d projects.json repo missing on disk: held, naming the project and projects.json, nothing closed', async (t) => {
  const missing = path.join(os.tmpdir(), 'md-1240-gone-' + Math.random().toString(36).slice(2), 'Demake');
  const f = await floor(t, { entries: (repo) => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, repo: missing, base: 'main' }] });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone(), 'the card stays open');
  const text = f.bossText();
  assert.match(text, new RegExp(DEMAKE));
  assert.match(text, /projects\.json/);
});

test('T4e projects.json entry with no base: held, the mail says to add a base', async (t) => {
  const f = await floor(t, { typed: true, entryBase: null });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone(), 'the card stays open');
  assert.equal(f.tip(), f.tip('main'));
  assert.ok(!f.onBase(f.head()), 'nothing merged');
  assert.match(f.bossText(), /\badd\b[^\n]*"?base"?|base[^\n]*\badd\b/i);
});

// ---- T2b / T5: the accept replays a done whose card has no typed branch -------------------------------------------

test('T2b projects.json edited between review open and accept: the accept uses the new entry and merges', async (t) => {
  const missing = path.join(os.tmpdir(), 'md-1240-gone-' + Math.random().toString(36).slice(2), 'Demake');
  const f = await floor(t, { entries: () => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, repo: missing, base: 'main' }] });
  const head = f.head();
  await f.driveToReview();
  f.writeProjects(f.entriesFor(f.repo));
  f.report(f.accept());
  await f.settled();
  await f.until(() => f.isDone() || f.onBase(head), 'the merge', 30000);
  assert.ok(f.onBase(head), 'the branch merged into main through the edited entry');
  nothingToMerge(f);
});

// ---- T6: the backstop holds ----------------------------------------------------------------------------------------

test('T6 project registered but missing from a pinned repo map, done names a branch: held, mail names branch and reason', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1, 'one unmerged mail');
  assert.equal((await f.heldRows()).length >= 1, true, 'a review-held-unmerged log row');
  assert.match(f.bossText(), new RegExp(A));
  assert.ok(!f.onBase(f.head()));
});

test('T6a branch the done names is not in the repo: held, reason "not found", branch named', async (t) => {
  const f = await floor(t, { doneBranches: ['w1/ghost'] });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.match(f.bossText(), /w1\/ghost/);
  assert.match(f.bossText(), /not found/i);
  assert.equal((await f.unmergedMails()).length, 1);
});

test('T6b projects.json repo missing on disk, no typed branch: held, repo problem named', async (t) => {
  const missing = path.join(os.tmpdir(), 'md-1240-gone-' + Math.random().toString(36).slice(2), 'Demake');
  const f = await floor(t, { entries: () => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, repo: missing, base: 'main' }] });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  assert.match(f.bossText(), new RegExp(A));
  assert.match(f.bossText(), /missing|does not exist|not exist|not on disk/i);
});

for (const [label, bad] of [['relative repo path', { repo: '../demake' }], ['~ repo path', { repo: '~/demake' }], ['no repo key', {}]]) {
  test('T6k ' + label + ' in projects.json: held, the entry named, never nothing to merge (card 862)', async (t) => {
    const f = await floor(t, { entries: () => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, base: 'main', ...bad }] });
    await f.drive();
    nothingToMerge(f);
    assert.ok(!f.isDone());
    assert.equal((await f.unmergedMails()).length, 1);
    assert.match(f.bossText(), new RegExp(A));
    assert.match(f.bossText(), /absolute|"repo"/i);
  });
}

test('T6j the ancestor check fails with git exit 128 (base ref invalid): held, git stderr quoted', async (t) => {
  const f = await floor(t, { entryBase: 'nosuchbase' });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  assert.match(f.bossText(), /nosuchbase|not a valid|fatal/i);
});

test('T6d Boss reassigns the held card (todo): triage cleared, card not closed', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.ok(f.card().bossTriage, 'the hold sets bossTriage');
  f.bossPatch({ status: 'todo', assignee: 'w1' });
  await f.until(() => !f.card().bossTriage, 'the triage to clear');
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1, 'no further mail');
});

test('T8b repo path edited between accept and replay: held, nothing merged', async (t) => {
  const f = await accepted(t);
  const other = path.join(f.tmp, 'other-repo');
  git('clone', '-q', f.repo, other);
  f.writeProjects(f.entriesFor(other));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.equal(git('-C', other, 'rev-parse', 'origin/main'), f.before);
  assert.equal(git('-C', other, 'rev-parse', 'main'), f.before);
  assert.match(heldText(f), /changed since review/i);
});
