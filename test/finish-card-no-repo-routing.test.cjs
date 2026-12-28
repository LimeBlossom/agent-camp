'use strict';

// A done marked noRepo on a card with no repo work closes with merge:false, whatever its project; a code card's done, or one whose sender has an unmerged branch, does not.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');
const { fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

async function setup(card, opts) {
  const mh = memoryHive(opts);
  const { hive, home } = mh;
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'r1', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'card-1', title: 'Research', assignee: 'w1', status: 'doing', kind: 'research', dependsOn: [], createdAt: '2026-12-09T00:00:00.000Z', ...card }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  mh.store.mkdirp(path.join(outbox, '.sent'));
  return { mh, hive, home, outbox };
}

async function drain(extra, card = {}, opts = {}) {
  const { mh, hive, home, outbox } = await setup(card, opts);
  mh.store.writeText(path.join(outbox, 'done-card-1.json'), JSON.stringify({ to: 'boss', act: 'done', cardId: 'card-1', subject: 'card-1 done', body: 'finished', ...extra }));
  hive.drainOutboxes(path.join(home, 'hive', 'agents'));
  return { hive, card: hive.ledgerTasks().find((c) => c.id === 'card-1') };
}

const drainDone = async (...args) => (await drain(...args)).card;
const tokensRefused = (hive) => hive.logTail(100).some((e) => e.kind === 'done-refused-tokens' && e.id === 'card-1');

test('a noRepo done on a card with no project closes with merge:false', async () => {
  assert.equal((await drainDone({ noRepo: true })).merge, false);
});

test('an untyped code card done without the noRepo mark is not closed as merge:false', async () => {
  assert.notEqual((await drainDone({})).merge, false);
});

test('a noRepo done on a Studio research card closes with merge:false', async () => {
  assert.equal((await drainDone({ noRepo: true }, { project: 'Studio', branch: null })).merge, false);
});

test('a noRepo done on a code card is not closed as merge:false', async () => {
  assert.notEqual((await drainDone({ noRepo: true }, { project: 'Studio', kind: 'code' })).merge, false);
});

test('a noRepo done whose sender has an unmerged branch in the project repo is not closed as merge:false', async () => {
  const project = { ffMerge: { repos: { Studio: '/repo' }, bases: { Studio: 'main' } } };
  const card = { project: 'Studio', branch: null };
  const withCommits = (count) => ({ ...project, git: fakeGitRunner([
    ['rev-parse refs/heads/w1/card-1', 'a'.repeat(40)],
    ['rev-list --count refs/heads/main..refs/heads/w1/card-1', count],
  ]) });
  assert.equal((await drainDone({ noRepo: true }, card, withCommits('0'))).merge, false);
  assert.notEqual((await drainDone({ noRepo: true }, card, withCommits('1'))).merge, false);
});

const CAMP_CARD = { project: 'PokeCamp', kind: 'research', branch: null };
const OUTSIDE = { needsBossDecision: { q: 'Merge by hand, then close card-1: w1/card-1 @ abc in /vault (into main)' } };
const campRepo = (count) => ({
  ffMerge: { repos: { Camp: '/repo' }, bases: { Camp: 'main' } },
  git: fakeGitRunner([
    ['rev-parse refs/heads/w1/card-1', 'a'.repeat(40)],
    ['rev-list --count refs/heads/main..refs/heads/w1/card-1', count],
  ]),
});

test('a noRepo done on a PokeCamp research card needs no tokens and closes with merge:false', async () => {
  const { hive, card } = await drain({ noRepo: true }, CAMP_CARD, campRepo('0'));
  assert.equal(tokensRefused(hive), false);
  assert.equal(card.merge, false);
});

test('a PokeCamp done handing the Boss commits from another repo needs no tokens and reaches the Boss', async () => {
  const { hive, card } = await drain(OUTSIDE, CAMP_CARD, campRepo('0'));
  assert.equal(tokensRefused(hive), false);
  assert.ok(hive.inbox('god').some((m) => m.subject === 'card-1 done'));
  assert.notEqual(card.status, 'done');
  assert.notEqual(card.merge, false);
});

test('a PokeCamp done with unmerged commits in the Camp repo, on a code card, or with no mark still needs tokens', async () => {
  for (const [extra, card, count] of [
    [{ noRepo: true }, CAMP_CARD, '1'],
    [OUTSIDE, CAMP_CARD, '1'],
    [{ noRepo: true }, { ...CAMP_CARD, kind: 'code', tests: false }, '0'],
    [{}, CAMP_CARD, '0'],
  ]) {
    const r = await drain(extra, card, campRepo(count));
    assert.equal(tokensRefused(r.hive), true, JSON.stringify([extra, card, count]));
    assert.notEqual(r.card.merge, false);
  }
});

test('a done held for a Boss decision leaves the card open with no review card', async () => {
  const { hive, card } = await drain({ needsBossDecision: { q: 'Merge by hand, then close card-1: w1/card-1 @ abc in /repo (into main)' } }, { project: 'Studio' });
  assert.notEqual(card.status, 'done');
  assert.notEqual(card.merge, false);
  assert.equal(hive.openReviewCardsOf('card-1').length, 0);
  // The same done without the decision does open one, so the count above can fail.
  const plain = await drain({}, { project: 'Studio' });
  assert.equal(plain.hive.openReviewCardsOf('card-1').length, 1);
});
