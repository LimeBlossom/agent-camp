'use strict';

// A card whose whole work is a ~/.claude change has no branch to declare testsReady on: its tests travel in the change,
// and the reviewer runs them. Branch work in the card's repo keeps the tests step, whatever the done says of itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { configFloor, ID, AGENT, HOOK, HOOK_TEST } = require('../test-support/claude-config-floor.cjs');

const FILES = { [HOOK]: 'guard\n', [HOOK_TEST]: 'test\n' };
const PATHS = Object.keys(FILES);

/** A card with a tests step and no testsReady, in a project with no repo. */
async function setup(t, fence = { fence: null }, project = { entries: () => [{ name: 'ChillSeekersDemake', repo: null }] }) {
  const c = await configFloor(t, { ...fence, ...project });
  assert.ok(c.f.hive.patchTask(ID, { steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }] }));
  c.edit(FILES);
  c.held = async () => (await c.f.logs()).filter((x) => x.kind === 'done-refused-tests-ready').length;
  return c;
}

test('finish_card on a ~/.claude card with a tests step reaches review', async (t) => {
  const c = await setup(t);
  const res = await c.finish(c.scratch(), { claudeChange: c.change(PATHS) });
  assert.ok(!res.isError, res.text);
  assert.equal(await c.held(), 0, 'the done owes no testsReady');
  assert.ok(c.claude(), 'the change is on the card');
  assert.ok(c.f.openReview(), 'a review is open');
});

async function replaysHeldDone(t, ...args) {
  const c = await setup(t, ...args);
  const outbox = path.join(c.hiveRoot, 'agents', AGENT, 'outbox');
  const full = path.join(outbox, 'held-done.json');
  const archived = path.join(outbox, '.sent', 'held-done.json');
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.writeFileSync(archived, JSON.stringify({ to: 'boss', act: 'done', subject: `${ID}: change`, cardId: ID, body: 'x', claudeChange: c.change(PATHS) }));
  c.f.hive.holdDoneForPiece(ID, 'testsReady', { from: AGENT, full, archived });
  c.f.hive.routeOnce();
  await c.f.settled();
  await c.quiet();
  assert.ok(c.f.openReview(), 'the replayed done opened a review');
}

test('a held done of this kind replays', (t) => replaysHeldDone(t));
test('it replays in a project with a repo and no branch work', (t) => replaysHeldDone(t, { fence: null }, {}));

test('finish_card from a clean worktree of a project with a repo reaches review, and the accept closes the card', async (t) => {
  const c = await setup(t, { fence: null }, {});
  const wt = path.join(c.scratch(), 'project-wt');
  execFileSync('git', ['-C', c.f.repo, 'worktree', 'add', '-q', '-b', `${AGENT}/${ID}`, wt]);
  const res = await c.finish(wt, { claudeChange: c.change(PATHS) });
  assert.ok(!res.isError, res.text);
  assert.equal(await c.held(), 0, 'the done owes no testsReady');
  assert.ok(c.f.openReview(), 'a review is open');
  // With no testsReady, the reviewer's evidence is owed for both steps.
  await c.verdict(c.f.accept({ coverage: [{ step: 1, evidence: 'tests/guard.test.py passes' }, { step: 2, evidence: 'guard added' }] }));
  await c.answer('good');
  c.applied(FILES);
});

/** The same card in a project with a repo, where the worker's own branch for it holds unmerged commits. */
const setupMixed = (t) => setup(t, { fence: null }, { branches: [{ name: `${AGENT}/${ID}`, commits: 1 }] });

test('a done marked noRepo on a card with unmerged branch work keeps the tests step', async (t) => {
  const c = await setupMixed(t);
  await c.send(PATHS, {}, { fields: { noRepo: true } });
  assert.equal(await c.held(), 1);
  assert.ok(!c.f.openReview());
});

test('a held done on a card with unmerged branch work does not replay without a testsReady', async (t) => {
  const c = await setupMixed(t);
  const outbox = path.join(c.hiveRoot, 'agents', AGENT, 'outbox');
  const full = path.join(outbox, 'held-done.json');
  const archived = path.join(outbox, '.sent', 'held-done.json');
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.writeFileSync(archived, JSON.stringify({ to: 'boss', act: 'done', subject: `${ID}: change`, cardId: ID, body: 'x', noRepo: true, claudeChange: c.change(PATHS) }));
  // Asked directly: the replay sweep defers this git read to a later tick, so routing once would not reach the probe.
  const held = { from: AGENT, full, archived, piece: 'testsReady' };
  assert.equal(c.f.hive.pieceLanded(held, c.card(), c.f.ledger()), false);
});

test("another worker's unmerged branch for the card keeps the tests step, though the done does not name it", async (t) => {
  const c = await setup(t, { fence: null }, {});
  const wt = path.join(c.scratch('w2'), 'project-wt');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  execFileSync('git', ['-C', c.f.repo, 'worktree', 'add', '-q', '-b', `w2/${ID}`, wt]);
  fs.writeFileSync(path.join(wt, 'work.txt'), 'work\n');
  execFileSync('git', ['-C', wt, 'add', 'work.txt']);
  execFileSync('git', ['-C', wt, 'commit', '-qm', 'project work']);
  const archived = path.join(c.hiveRoot, 'agents', AGENT, 'outbox', '.sent', 'held-done.json');
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.writeFileSync(archived, JSON.stringify({ to: 'boss', act: 'done', subject: `${ID}: change`, cardId: ID, body: 'x', claudeChange: c.change(PATHS) }));
  const held = { from: AGENT, full: archived, archived, piece: 'testsReady' };
  assert.equal(c.f.hive.pieceLanded(held, c.card(), c.f.ledger()), false);
});

test('only a done that brings changed files is excused', async (t) => {
  const c = await setup(t);
  await c.send([], {}, { fields: { noRepo: true } });
  assert.equal(await c.held(), 1, 'a withdrawn change brings no tests');
  await c.send(undefined, {}, { fields: { noRepo: true } });
  assert.equal(await c.held(), 2, 'no repo work alone is not excused');
  assert.ok(!c.f.openReview());
});

test('a card fenced to ~/.claude still declares its tests, in its copy', async (t) => {
  const c = await setup(t, {});
  c.f.hive.setRedOnBaseDeps({ run: async () => null });
  c.f.hive.setTestsReadyObserver(async (_sender, cardId, ready) => {
    c.f.hive.settleTestsCheckpoint(cardId, 'Checkpoint: failing tests committed; implementing.', 'restart', ready.head);
    return { fired: true };
  });
  const { cwd } = await c.start();
  c.edit({ [HOOK_TEST]: FILES[HOOK_TEST] }, cwd);
  await c.finish(cwd);
  assert.equal(await c.held(), 1);
  assert.ok(!c.f.openReview());
  const tests = await c.finish(cwd, { uncovered: [], paths: [HOOK_TEST] });
  assert.match(tests.text, /restarted you for the implement step/);
  assert.ok(c.card().testsReady, 'the copy is where the tests are declared');
});
