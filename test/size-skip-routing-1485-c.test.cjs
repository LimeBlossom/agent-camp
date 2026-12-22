'use strict';

// Part 3 of the 1485 size-skip routing tests (split to stay under the 120s file cap); the contract and seams are in test-support/size-skip-routing-1485-fixture.cjs.

const test = require('node:test');
const { assert, fs, os, path, spawnSync, HiveManager, owedFindings, TARGET, BRANCH, ID, REVIEWER, TOKENS, CLEAN, GREEN, sleep, git, BASE_TEXT, CARD, DONE_BODY, CHANGES, changeOf, floor, notSkippedLogAt, rmTree, loadTs } = require('../test-support/size-skip-routing-1485-fixture.cjs');

// ---- camp-suite evidence re-entry ----

test('a skipped done re-entering with evidence runs the card checks again and opens no review card', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head) && f.card().status === 'done', 'the merge and close');
  assert.ok(f.diffReads() >= 2, 'the evidence re-entry measured again');
  assert.equal(f.reviewCards().length, 0);
});

for (const name of Object.keys(CHANGES)) {
  test(`an evidence re-entry after escalation, send-back, owed findings, review.by, reassignment, Lime approval or net higher opens a review card and logs review-skip-revoked and skippedDoneOf(card) is undefined (${name})`, async (t) => {
    const f = await floor(t);
    const release = f.holdSuite();
    const head = f.work(5);
    f.done();
    await f.waitFor(() => { const s = f.skipped(); return s && s.head === head; }, name + ': the skip');
    f.patch(changeOf(f, name));
    release();
    await f.waitFor(() => f.revokes().length > 0, name + ': review-skip-revoked');
    await f.waitFor(() => !!f.openReview(), name + ': the review card');
    assert.equal(f.skipped(), undefined, name);
  });
}

test('a merged skipped card whose skippedDone was lost to a restart opens a review card on its next done', async (t) => {
  const f = await floor(t);
  f.hive.closeAfterMerge = () => 'skipped';
  const head = f.work(5);
  f.done();
  await f.waitFor(() => f.landed(head), 'the merge');
  await f.restart();
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card after the restart');
  assert.notEqual(f.card().status, 'done');
});

test('a no-branch done opens a review card and logs no review-skipped-small; a no-branch done after a skip at an older head opens a review card and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t, { noBranch: true });
  f.done();
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipLogs().length, 0);

  const g = await floor(t);
  await g.skipAt();
  g.patch({ branch: undefined });
  g.done('node --test test/ok.test.cjs: 1 passed, 0 failed');
  await g.waitFor(() => g.skipped() === undefined, 'the no-branch done dropped the entry');
  await g.waitFor(() => !!g.openReview(), 'the review card');
});

// ---- the tail and the merge outcomes revoke ----

test('a skipped done whose merge awaits review opens a review card, logs review-skip-revoked and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const head = f.work(5);
  f.patch({ testsReady: { branch: BRANCH, head } });
  f.done();
  await f.waitFor(() => f.skipLogs().length > 0, 'the skip');
  await f.waitFor(() => f.revokes().length > 0 && !!f.openReview(), 'the revoke and review card');
  assert.equal(f.skipped(), undefined);
});

test('a skipped done held for Lime approval opens a review card, logs review-skip-revoked and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const release = f.holdSuite();
  const head = f.work(5);
  f.done();
  await f.waitFor(() => { const s = f.skipped(); return s && s.head === head; }, 'the skip');
  f.patch({ approvalRequired: true });
  release();
  await f.waitFor(() => f.revokes().length > 0 && !!f.openReview(), 'the revoke and review card');
  assert.equal(f.skipped(), undefined);
});

const unavailable = { ok: false, infra: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
const nit = { id: 'nb#1', text: 'src/feature.txt:41 name the added lines' };
const nonBlocking = { ok: true, skipped: false, blocking: [], nonBlocking: [{ severity: 'non-blocking', text: nit.text }], findings: [nit] };
for (const [name, rev] of [['unavailable', unavailable], ['non-blocking', nonBlocking]]) {
  test(`a skipped done whose merge review is unavailable opens one review card, logs review-skip-revoked and leaves skippedDoneOf(card) undefined; a skipped done with non-blocking findings does the same (${name})`, async (t) => {
    const f = await floor(t);
    f.state.rev = rev;
    f.work(5);
    f.done();
    await f.waitFor(() => f.revokes().length > 0 && !!f.openReview(), name + ': the revoke and review card');
    assert.equal(f.reviewCards().length, 1, name + ': one review card');
    assert.equal(f.skipped(), undefined, name);
  });
}

const RED = async () => ({ ok: false, reason: 'Full Camp suite found regressions', failing: ['test/ok.test.cjs: ok'], messages: [{ label: 'test/ok.test.cjs: ok', message: 'boom' }] });

test('a skipped done with a red Camp suite is declined, opens no review card, logs review-skip-revoked gate-red and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.suite = RED;
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'gate-red'), 'review-skip-revoked gate-red');
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.skipped(), undefined);
});

test('a skipped done whose gate is infra-unknown logs review-skip-revoked gate-unknown and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.suite = async () => { throw new Error('suite leaked temp folders'); };
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'gate-unknown'), 'review-skip-revoked gate-unknown');
  assert.equal(f.skipped(), undefined);
});

// The target gains a conflicting commit while the merge review runs.
const conflictRev = (f) => { let once = false; return () => { if (!once) { once = true; fs.appendFileSync(path.join(f.repo, 'src/feature.txt'), 'target edit\n'); git('-C', f.repo, 'commit', '-qam', 'conflicting target edit'); } return CLEAN; }; };
// The target ref is locked while the merge review runs, so the landing fails.
const lockedRev = (f) => () => { fs.writeFileSync(path.join(f.repo, '.git', 'refs', 'heads', 'lime', 'local.lock'), ''); return CLEAN; };

test('a skipped done whose merge conflicts logs review-skip-revoked merge-conflict and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.rev = conflictRev(f);
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'merge-conflict'), 'review-skip-revoked merge-conflict');
  assert.equal(f.skipped(), undefined);
});

test('a skipped done whose merge fails logs review-skip-revoked merge-failed and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  f.state.rev = lockedRev(f);
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'merge-failed'), 'review-skip-revoked merge-failed');
  assert.equal(f.skipped(), undefined);
});

test('a skipped done whose merge review declines logs review-skip-revoked review-declined and leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const bug = { id: 'bl#1', text: 'src/feature.txt:41 crashes on null input' };
  f.state.rev = { ok: true, skipped: false, blocking: [{ severity: 'blocking', text: bug.text }], nonBlocking: [], findings: [bug] };
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().some((r) => r.reason === 'review-declined'), 'review-skip-revoked review-declined');
  assert.equal(f.skipped(), undefined);
});

test('a revoke leaves skippedDoneOf(card) undefined, and a repeat done at the same head runs the git reads again', async (t) => {
  const f = await floor(t);
  f.state.suite = RED;
  f.work(5);
  f.done();
  await f.waitFor(() => f.revokes().length > 0, 'the revoke');
  assert.equal(f.skipped(), undefined);
  f.state.suite = GREEN;
  // Card 3523: the decline sent the card back to the pool; w1 takes it again before its repeat done.
  if (!f.card().assignee) assert.ok(f.patch({ assignee: 'w1', status: 'doing' }), 'w1 takes the card back');
  const reads = f.diffReads();
  f.done();
  await f.waitFor(() => f.diffReads() > reads, 'the repeat measure');
});

// ---- recheck at close ----

async function changedBeforeClose(t, name) {
  const f = await floor(t);
  const a = await f.skipAt();
  f.patch(changeOf(f, name));
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.notEqual(f.card().status, 'done');
  return { f, a };
}

test('a skipped card escalated before close is not closed and opens a review card at the merged head', async (t) => {
  const { f, a } = await changedBeforeClose(t, 'escalation');
  assert.equal(f.openReview().reviewOf.head, a, 'reviews the merged head');
});
test('a skipped card given a sentBackHead before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'send-back'));
test('a skipped card with owed findings before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'owed findings'));
test('a skipped card reassigned before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'reassignment'));
test('a skipped card needing Lime approval before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'Lime approval'));
test('a skipped card with netHigherHeld before close is not closed and opens a review card', (t) => changedBeforeClose(t, 'net higher'));

test('a skipped card escalated before close leaves skippedDoneOf(card) undefined', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  f.patch(changeOf(f, 'escalation'));
  f.landElsewhere(a);
  await f.waitFor(() => !!f.openReview(), 'the review card');
  assert.equal(f.skipped(), undefined);
});

test('a skipped card already closed before closeAfterMerge opens no review card, is not closed twice and skippedDoneOf(card) is undefined', async (t) => {
  const f = await floor(t);
  const a = await f.skipAt();
  f.patch({ status: 'done', result: 'closed by the Boss' });
  f.landElsewhere(a);
  await f.settle();
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.card().result, 'closed by the Boss');
  assert.equal(f.skipped(), undefined);
});

for (const [name, setup] of [['red gate', (f) => { f.state.suite = RED; }], ['failed merge', (f) => { f.state.rev = lockedRev(f); }]]) {
  test(`skip a 5-line done at head A, revoke it by a red gate (and again by a failed merge), land head A by another route, then closeAfterMerge does not close the card and a review card is open (${name})`, async (t) => {
    const f = await floor(t);
    setup(f);
    const a = f.work(5);
    f.done();
    await f.waitFor(() => f.revokes().length > 0, name + ': the revoke');
    assert.equal(f.skipped(), undefined, name);
    try { fs.rmSync(path.join(f.repo, '.git', 'refs', 'heads', 'lime', 'local.lock'), { force: true }); } catch { /* none */ }
    f.landElsewhere(a);
    await f.waitFor(() => !!f.openReview(), name + ': the review card');
    assert.notEqual(f.card().status, 'done', name);
  });
}
