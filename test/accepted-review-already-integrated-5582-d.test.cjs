'use strict';

// Card 5582 (part d): see test-support/accepted-review-5582-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CARD, TOKENS, git, floor, seedReviews, addCommit, floorOpen, loopMails, reviewCount, closeReviews, HiveManager, REVIEW_LOOP_LIMIT } = require('../test-support/accepted-review-5582-fixture.cjs');

// Follow-up 5582-2: only an open card (todo, doing, blocked) is closed on an accept; a terminal or unknown status is not.

function closeRows(f) {
  f.hive.flushWritesSync();
  const file = path.join(f.hive.root(), 'log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('review-held-done-closed'));
}
// Count landPush calls; the closed card must not even try to push.
function countPush(f) {
  const state = { n: 0 };
  const real = f.hive.landPush.bind(f.hive);
  f.hive.landPush = (...a) => { state.n++; return real(...a); };
  return state;
}
// writeTasks may normalize a status; the precondition fails loudly when the path would not be exercised.
function setStatus(f, status) {
  const card = { ...f.card(), status };
  if (status === undefined) delete card.status;
  f.hive.writeTasks([card]);
  assert.equal(f.card().status, status, 'the ledger did not keep status ' + String(status));
}

test("test 'an open card in todo, doing or blocked closes once on the accept': loop the 3 statuses, assert exactly one log row and one landPush", async (t) => {
  for (const status of ['todo', 'doing', 'blocked']) {
    const f = await floor(t);
    setStatus(f, status);
    const push = countPush(f);
    f.done();
    assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
    f.done();
    assert.equal(closeRows(f).length, 1, status);
    assert.equal(push.n, 1, status);
  }
});

const TERMINAL = ['closed', 'declined', 'failed'];
const UNKNOWN = ['archived'];

async function restartedHive(f) {
  const hive = new HiveManager(() => f.home);
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: f.repo } });
  let pushes = 0;
  const real = hive.landPush.bind(hive);
  hive.landPush = (...a) => { pushes++; return real(...a); };
  const msg = hive.normalize({ to: 'boss', act: 'done', subject: CARD + ' done', cardId: CARD, body: 'Branch bulbasaur/' + CARD + ' @ ' + f.tip + '.' }, 'bulbasaur');
  hive.autoFfMergeOnDone('bulbasaur', msg, hive.tasks().tasks, false);
  hive.flushWritesSync();
  return { hive, pushes: () => pushes, card: () => hive.tasks().tasks.find((x) => x.id === CARD) };
}

async function neverClosed(t, statuses) {
  for (const status of statuses) {
    const f = await floor(t);
    setStatus(f, status);
    const before = JSON.stringify(f.card());
    const push = countPush(f);
    f.done();
    f.done();
    assert.equal(JSON.stringify(f.card()), before, status);
    assert.equal(closeRows(f).length, 0, status);
    assert.equal(push.n, 0, status);
  }
}

test("test 'a closed, declined or failed card is never closed again': precondition assert f.card().status round-trips through writeTasks (else the test fails loudly); wrap f.hive.landPush counter; flushWritesSync then count log rows", (t) => neverClosed(t, TERMINAL));
test("test 'an unknown or missing status is not closable': same harness", (t) => neverClosed(t, UNKNOWN));

test("test 'the replayed-done caller skips a terminal card': add id to f.hive.replayedReviewDones, call the merge-result handler, assert same zero effects; open card still closes once (existing)", async (t) => {
  for (const status of [...TERMINAL, ...UNKNOWN]) {
    const f = await floor(t);
    setStatus(f, status);
    const before = JSON.stringify(f.card());
    const push = countPush(f);
    assert.equal(f.hive.closeReplayedReviewDone(CARD, f.tip, 'lime/local', false), false, status);
    assert.equal(JSON.stringify(f.card()), before, status);
    assert.equal(closeRows(f).length, 0, status);
    assert.equal(push.n, 0, status);
  }
});

test("test 'a restart on a terminal card closes nothing' (one case each)", async (t) => {
  for (const status of [...TERMINAL, ...UNKNOWN]) {
    const f = await floor(t);
    setStatus(f, status);
    const before = JSON.stringify(f.card());
    const r = await restartedHive(f);
    assert.equal(JSON.stringify(r.card()), before, status);
    assert.equal(r.pushes(), 0, status);
    assert.equal(closeRows({ hive: r.hive }).length, 0, status);
  }
});

test('a card edited back to blocked after a closed status closes once on its accept', async (t) => {
  const f = await floor(t);
  setStatus(f, 'closed');
  f.done();
  assert.equal(closeRows(f).length, 0);
  setStatus(f, 'blocked');
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  f.done();
  assert.equal(closeRows(f).length, 1);
});

test("test 'a restart on an open card closes it exactly once' (per status)", async (t) => {
  for (const status of ['todo', 'doing', 'blocked']) {
    const f = await floor(t);
    setStatus(f, status);
    const r = await restartedHive(f);
    r.hive.autoFfMergeOnDone('bulbasaur', r.hive.normalize({ to: 'boss', act: 'done', subject: CARD + ' done', cardId: CARD, body: 'Branch bulbasaur/' + CARD + ' @ ' + f.tip + '.' }, 'bulbasaur'), r.hive.tasks().tasks, false);
    assert.equal(r.card().status, 'done', status);
    assert.equal(closeRows({ hive: r.hive }).length, 1, status);
  }
});

test("test 'a closed card edited back to todo closes once while the accept covers the head'", async (t) => {
  const f = await floor(t);
  setStatus(f, 'closed');
  f.done();
  setStatus(f, 'todo');
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(closeRows(f).length, 1);
});

test("test 'a closed card edited back to todo stays open when the tip moved'", async (t) => {
  const f = await floor(t);
  setStatus(f, 'closed');
  f.done();
  f.hive.writeTasks([{ ...f.card(), status: 'todo', reviewPassed: { ...f.card().reviewPassed, head: 'a'.repeat(40) } }]);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(closeRows(f).length, 0);
});

test("test 'repeated done on a terminal card stays a no-op': call f.done() 3x", async (t) => {
  const f = await floor(t);
  setStatus(f, 'closed');
  const before = JSON.stringify(f.card());
  const push = countPush(f);
  f.done(); f.done(); f.done();
  assert.equal(JSON.stringify(f.card()), before);
  assert.equal(push.n, 0);
  assert.equal(closeRows(f).length, 0);
  assert.equal(f.hive.replayedReviewDones.size, 0);
});

test('a restart on a done card closes nothing', async (t) => {
  const f = await floor(t);
  f.done();
  f.hive.flushWritesSync();
  const before = JSON.stringify(f.card());
  const hive = new HiveManager(() => f.home);
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: f.repo } });
  const msg = hive.normalize({ to: 'boss', act: 'done', subject: CARD + ' done', cardId: CARD, body: 'Branch bulbasaur/' + CARD + ' @ ' + f.tip + '.' }, 'bulbasaur');
  hive.autoFfMergeOnDone('bulbasaur', msg, hive.tasks().tasks, false);
  assert.equal(JSON.stringify(hive.tasks().tasks.find((x) => x.id === CARD)), before);
  assert.equal(closeRows({ hive }).length, 1);
});

// Card followup-5582-3: a tip lookup is classified by git status. A missing branch counts as contained (the repo proven good
