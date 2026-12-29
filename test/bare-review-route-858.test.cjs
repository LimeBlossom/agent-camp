'use strict';

// Card 858: no card waits on a bare Boss review. Red tests pinning the API (src/main/reviewWaitRoute.ts,
// registered on HiveManager in hive.ts):
//   hive.routeReviewWait(cardId, { cause, reason?, head? }) -> 'worker' | 'reviewer' | 'lime' | 'pool'
//     WORKER: todo, review cleared, reason in notes, one mail to the assignee.
//     REVIEWER: openReviewCard, review.by = that review card's assignee.
//     LIME: a humanQA ask carrying the reason, review.by === 'lime'.
//     POOL: todo, assignee cleared, review cleared.
//   hive.validReviewWait(card) -> bool: by 'lime' needs an open Lime ask; by <agent> needs reviewerLive(by)
//     AND an open review card of the card assigned to by; absent/'boss'/non-string/dead is invalid.
//   hive.revalidateReviewWait(cardId, event) with event 'reassigned' | 'review-card-closed'.
//   hive.clearReviewWait(cardId) for a source card closed/failed/archived/backlogged.
//   hive.rerouteBareReviews() -> { count, routed: [{id, route}] }; matches review && !validReviewWait; idempotent;
//     runs at startup and on every pool beat.
// Causes: close-declined, close-refused, close-declined-late, legacy-review, approved-merge-failed,
//   infra-hold-cap, net-higher-hold, auto-merge-refused, done-deferred, ambiguous-approve,
//   approval-no-action, done-auto-block, tests-ready.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { poolWorkError } = loadTs('src/shared/poolCard.ts');
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const SRC = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8');

async function floor(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bare-review-858-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'rvA', name: 'RevA', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: 'rvB', name: 'RevB', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  const base = { assignee: 'bulbasaur', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', brief: 'b' };
  hive.writeTasks(cards.map((c) => ({ ...base, title: c.id, status: 'doing', ...c })));
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  return { hive, home, card };
}
const bare = (extra = {}) => ({ id: 'c1', status: 'doing', review: { requestedAt: '2026-12-11T10:00:00.000Z' }, ...extra });
const mailsTo = (home, agent) => {
  const dir = path.join(home, 'hive', 'agents', agent, 'inbox');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
};
const noBare = (c) => assert.ok(!c.review || typeof c.review.by === 'string', `${c.id} holds a bare review`);

// ---- per-setter rows ----
function workerRow(cause, reason) {
  return async (t) => {
    // A network allow list keeps the card off the pool (card 3523 rule e), so it stays with its worker.
    const { hive, home, card } = await floor(t, [bare({ netAllow: 'example.com' })]);
    assert.equal(hive.routeReviewWait('c1', { cause, reason }), 'worker');
    const c = card('c1');
    assert.equal(c.review, undefined);
    assert.equal(c.status, 'todo');
    assert.equal(c.assignee, 'bulbasaur');
    assert.match(c.notes ?? '', new RegExp(reason.split(':')[1].trim().slice(0, 8)));
    // A declined Boss close mails the worker nothing (card 1962): the todo card and its note carry the reason.
    assert.equal(mailsTo(home, 'bulbasaur').length, 0);
    hive.routeReviewWait('c1', { cause, reason });
    assert.equal(mailsTo(home, 'bulbasaur').length, 0, 'a repeat mails nothing either');
    assert.equal((card('c1').notes ?? '').split(reason).length, 2, 'a repeat adds no second note');
  };
}
test('close declined routes to worker with reason', workerRow('close-declined', 'declined: rebase conflict in x'));
test('queued close refused routes to worker once', workerRow('close-refused', 'refused: head moved'));
test('queued close declined routes to worker', workerRow('close-declined-late', 'late decline: gate red'));

test('close declined on a handed-off pool card goes to the pool with its author as hint, no mail (card 3523)', async (t) => {
  const { hive, home, card } = await floor(t, [bare()]);
  assert.equal(card('c1').assignee, '', 'the write released the handed-off card');
  assert.equal(hive.routeReviewWait('c1', { cause: 'close-declined', reason: 'declined: gate red' }), 'pool');
  const c = card('c1');
  assert.equal(c.review, undefined);
  assert.equal(c.status, 'todo');
  assert.equal(c.preferredAssignee, 'bulbasaur');
  assert.match(c.notes ?? '', /gate red/);
  assert.equal(mailsTo(home, 'bulbasaur').length, 0);
});
test('legacy review signal migrates with a reviewer', async (t) => {
  const { hive, card } = await floor(t, [bare({ notes: 'bulbasaur: done sent; awaiting boss merge' })]);
  assert.equal(hive.routeReviewWait('c1', { cause: 'legacy-review' }), 'reviewer');
  assert.equal(typeof card('c1').review.by, 'string');
});
test('legacy testsReady-only signal goes to the worker', async (t) => {
  const { hive, card } = await floor(t, [bare({ notes: 'testsReady handoff', netAllow: 'example.com' })]);
  assert.equal(hive.routeReviewWait('c1', { cause: 'legacy-review', testsReadyOnly: true }), 'worker');
  assert.equal(card('c1').review, undefined);
});
/** Held for the Boss: one mail, a hold that waits on the Boss, and no ask written by Camp. */
const heldForBoss = (home, c) => {
  assert.equal(c.review, undefined);
  assert.equal(c.bossTriage?.waitingOn, 'boss');
  assert.equal((c.humanQA ?? []).filter((q) => !q.answeredAt && !q.dismissedAt).length, 0, 'Camp writes no ask');
  assert.equal(mailsTo(home, 'god').length, 1, 'the Boss is mailed once');
};
function bossRow(cause) {
  return async (t) => {
    const { hive, home, card } = await floor(t, [bare()]);
    assert.equal(hive.routeReviewWait('c1', { cause, reason: 'why: because-xyz' }), 'boss');
    heldForBoss(home, card('c1'));
    assert.match(card('c1').bossTriage.reason, /because-xyz/);
  };
}
function reviewerRow(cause) {
  return async (t) => {
    const { hive, card } = await floor(t, [bare()]);
    assert.equal(hive.routeReviewWait('c1', { cause }), 'reviewer');
    const c = card('c1');
    assert.ok(['rvA', 'rvB'].includes(c.review.by));
    const rc = hive.openReviewCardsOf('c1');
    assert.equal(rc.length, 1);
    assert.equal(rc[0].assignee, c.review.by, 'by names the review card assignee');
    assert.ok(hive.validReviewWait(c));
  };
}
test('approved merge failure is handed to the Boss', bossRow('approved-merge-failed'));
test('infra hold cap on a card needing no yes waits on the Boss, review kept, one mail, no Lime ask', async (t) => {
  const { hive, home, card } = await floor(t, [bare()]);
  assert.equal(hive.routeReviewWait('c1', { cause: 'infra-hold-cap', reason: 'why: because-xyz' }), 'boss');
  const c = card('c1');
  assert.equal(c.review.stage, 'boss-held');
  assert.equal(c.bossTriage.waitingOn, 'boss');
  assert.ok(hive.validReviewWait(c));
  assert.ok(!c.humanQA?.length, 'no Lime ask');
  assert.equal(c.approvalHandoff, undefined);
  const mails = mailsTo(home, 'god');
  assert.equal(mails.length, 1);
  assert.match(fs.readFileSync(path.join(home, 'hive', 'agents', 'god', 'inbox', mails[0]), 'utf8'), /because-xyz/);
});
test('net-higher hold is handed to the Boss, with no Lime ask', bossRow('net-higher-hold'));
test('ambiguous approve answer is handed to the Boss, with no re-ask', bossRow('ambiguous-approve'));
test('auto-merge refusal opens a reviewer review', reviewerRow('auto-merge-refused'));
test('plain approval with no action goes to reviewer', reviewerRow('approval-no-action'));
test('done auto-block routes to a reviewer', reviewerRow('done-auto-block'));
test('review-deferred done sets by to the assigned reviewer', reviewerRow('done-deferred'));
test('testsReady handoff returns card to the pool', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  assert.equal(hive.routeReviewWait('c1', { cause: 'tests-ready' }), 'pool');
  const c = card('c1');
  assert.equal(c.review, undefined);
  assert.equal(c.status, 'todo');
  assert.ok(!c.assignee);
});

// ---- by revalidation ----
test("deferred done releases on the new reviewer's pass", async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'done-deferred' });
  const [rc] = hive.openReviewCardsOf('c1');
  const other = rc.assignee === 'rvA' ? 'rvB' : 'rvA';
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === rc.id ? { ...x, assignee: other } : x)));
  hive.revalidateReviewWait('c1', 'review-card-closed');
  assert.equal(card('c1').review.by, other);
  assert.ok(hive.validReviewWait(card('c1')));
});
test('reassign keeps a live review and reroutes a dead one', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'auto-merge-refused' });
  const by = card('c1').review.by;
  hive.revalidateReviewWait('c1', 'reassigned');
  assert.equal(card('c1').review.by, by, 'a live review card by a live reviewer is kept');
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.reviewOf === 'c1' ? { ...x, status: 'done' } : x)));
  hive.revalidateReviewWait('c1', 'reassigned');
  assert.ok(hive.validReviewWait(card('c1')), 'a dead one is rerouted to a valid wait');
});
test('closed review card without verdict opens a new review', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'auto-merge-refused' });
  const [rc] = hive.openReviewCardsOf('c1');
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === rc.id ? { ...x, status: 'done' } : x)));
  hive.revalidateReviewWait('c1', 'review-card-closed');
  assert.equal(hive.openReviewCardsOf('c1').length, 1);
  assert.ok(hive.validReviewWait(card('c1')));
});
test('deferred done survives a closed review card', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'done-deferred' });
  const [rc] = hive.openReviewCardsOf('c1');
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === rc.id ? { ...x, status: 'done' } : x)));
  hive.revalidateReviewWait('c1', 'review-card-closed');
  assert.ok(hive.validReviewWait(card('c1')));
  assert.equal(card('c1').status !== 'done', true);
});
test('closing the source card clears its review and closes its open review card', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'auto-merge-refused' });
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === 'c1' ? { ...x, status: 'done' } : x)));
  hive.clearReviewWait('c1');
  assert.equal(card('c1').review, undefined);
  assert.equal(hive.openReviewCardsOf('c1').length, 0);
});

// ---- sweep ----
test('restart with passed review mails the worker once', async (t) => {
  const { hive, home, card } = await floor(t, [bare({ reviewPassed: { repo: '/x', worktree: '', branch: 'b', target: 'lime/local', head: 'abc' }, review: { requestedAt: '2026-12-11T10:00:00.000Z', by: 'rvA' } })]);
  hive.rerouteBareReviews();
  hive.rerouteBareReviews();
  assert.equal(mailsTo(home, 'bulbasaur').length, 1);
  assert.match(card('c1').notes ?? '', /send done again/);
  // A passed review cannot be pool-claimed, so the released card goes back to its author (card 3523).
  assert.equal(card('c1').assignee, 'bulbasaur');
});
test('restart reroutes a persisted boss review', async (t) => {
  const { hive, card } = await floor(t, [
    bare({ id: 'a', review: { requestedAt: '2026-12-01T00:00:00.000Z', by: 'boss' } }),
    bare({ id: 'b', review: { requestedAt: '2026-12-01T00:00:00.000Z', by: 7 } }),
    bare({ id: 'c', review: { requestedAt: '2026-12-01T00:00:00.000Z', by: 'ghost' } }),
    bare({ id: 'd' }),
  ]);
  const res = hive.rerouteBareReviews();
  assert.equal(res.count, 4);
  for (const id of ['a', 'b', 'c', 'd']) {
    assert.ok(!card(id).review || hive.validReviewWait(card(id)), id);
    noBare(card(id));
  }
});
test('startup sweep reroutes every bare review once', async (t) => {
  const { hive, card } = await floor(t, [bare({ id: 'a' }), bare({ id: 'b', approveAction: { kind: 'merge' } }), bare({ id: 'c', notes: 'testsReady handoff' })]);
  const res = hive.rerouteBareReviews();
  assert.equal(res.count, 3);
  assert.deepEqual(res.routed.map((r) => r.id).sort(), ['a', 'b', 'c']);
  for (const id of ['a', 'b', 'c']) noBare(card(id));
  assert.equal(card('b').bossTriage?.waitingOn, 'boss', 'an approve action goes to the Boss');
  assert.ok(!(card('b').humanQA ?? []).length, 'Camp writes no ask');
});
test('stale by does not suppress re-review or size skip', async (t) => {
  const { hive, card } = await floor(t, [bare({ review: { requestedAt: '2026-12-11T10:00:00.000Z', by: 'rvA' } })]);
  assert.equal(hive.validReviewWait(card('c1')), false, 'by names a reviewer but no open review card exists');
  assert.match(SRC('hiveSizeSkip.ts'), /validReviewWait/);
  assert.match(SRC('hiveReview.ts'), /validReviewWait/);
});
test('sweep is idempotent', async (t) => {
  const { hive } = await floor(t, [bare({ id: 'a' }), bare({ id: 'b' })]);
  assert.equal(hive.rerouteBareReviews().count, 2);
  assert.equal(hive.rerouteBareReviews().count, 0);
});
test('runtime bare review rerouted on next beat', async (t) => {
  const { hive, card } = await floor(t, [{ id: 'c1', status: 'doing' }]);
  hive.writeTasks(hive.tasks().tasks.map((x) => ({ ...x, review: { requestedAt: '2026-12-12T10:00:00.000Z' } })));
  hive.poolBeat?.() ?? hive.routeOnce();
  assert.ok(!card('c1').review || hive.validReviewWait(card('c1')));
});

// ---- type + removal guards ----
test('no setter writes a review without by', () => {
  for (const f of ['hiveTaskMessages.ts', 'autoUnblockDependents.ts', 'hiveMerge.ts', 'hiveInfraHold.ts', 'hiveAutoMerge.ts', 'hiveRouting.ts', 'hiveRework.ts', 'taskPatch.ts', 'taskPatchShared.ts', 'taskPatchGates.ts', 'taskPatchFields.ts', 'taskPatchAppends.ts', 'taskPatchPool.ts']) {
    assert.doesNotMatch(SRC(f), /review:\s*\{\s*requestedAt[^}]*\}(?![^]{0,40}by)/, `${f} still sets a bare review`);
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'main', 'reviewWaitRoute.ts')));
});
test('tsc rejects a review without by', () => {
  assert.match(SRC('hiveTypes.ts'), /by:\s*string/, 'ReviewWait.by is required');
  assert.doesNotMatch(SRC('hiveTypes.ts'), /requestedAt: string; by\?:/);
});
test('no boss-review kind remains AND no open card fails validReviewWait after the sweep', async (t) => {
  const wait = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'waitingOn.ts'), 'utf8');
  assert.doesNotMatch(wait, /boss-review/);
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'src', 'main', 'staleReviewWaits.ts')));
  assert.doesNotMatch(SRC('mainBeats.ts'), /staleReviewWaits/);
  const { hive, card } = await floor(t, [bare({ id: 'a' }), bare({ id: 'b', review: { requestedAt: '2026-12-01T00:00:00.000Z', by: 'boss' } })]);
  hive.rerouteBareReviews();
  for (const c of hive.tasks().tasks) assert.ok(!c.review || hive.validReviewWait(c), c.id);
});

// ---- remaining by rows ----
test('escalated review card keeps by', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'auto-merge-refused' });
  const by = card('c1').review.by;
  const [rc] = hive.openReviewCardsOf('c1');
  hive.writeTasks(hive.tasks().tasks.map((x) => (x.id === rc.id ? { ...x, escalated: true } : x)));
  hive.revalidateReviewWait('c1', 'review-card-closed');
  assert.equal(card('c1').review.by, by);
});
test('requeue sets by only to a live reviewer', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'auto-merge-refused' });
  const from = card('c1').review.by;
  hive.agentOff = (id) => id === from;
  hive.requeueReviewCards();
  const c = card('c1');
  assert.notEqual(c.review.by, from);
  assert.ok(hive.reviewerLive(c.review.by));
});
test('no live reviewer leaves the card waiting for one, with no Lime ask', async (t) => {
  const { hive, card } = await floor(t, [bare()]);
  hive.routeReviewWait('c1', { cause: 'auto-merge-refused' });
  hive.agentOff = () => true;
  hive.revalidateReviewWait('c1', 'reassigned');
  const c = card('c1');
  assert.equal(c.review.stage, 'no-reviewer');
  assert.ok(hive.validReviewWait(c));
  assert.equal((c.humanQA ?? []).length, 0);
});
test('lime answer clears by and routes', async (t) => {
  const asked = '2026-12-11T10:00:00.000Z';
  const { hive, card } = await floor(t, [bare({ review: { by: 'lime', requestedAt: asked }, humanQA: [{ q: 'why?', askedAt: asked, a: 'no', answeredAt: '2026-12-11T11:00:00.000Z' }] })]);
  hive.revalidateReviewWait('c1', 'lime-answered');
  const c = card('c1');
  assert.ok(!c.review || c.review.by !== 'lime');
  assert.equal(c.status, 'todo');
});
test('a lost Lime ask goes to the Boss and is not re-asked', async (t) => {
  const { hive, home, card } = await floor(t, [bare({ review: { by: 'lime', requestedAt: '2026-12-11T10:00:00.000Z' }, humanQA: [] })]);
  hive.revalidateReviewWait('c1', 'lime-ask-lost');
  heldForBoss(home, card('c1'));
});

// ---- card 920: a passed review must not strand an ownerless pool card ----
const passedCard = (extra = {}) => bare({ assignee: undefined, reviewPassed: { head: 'abc1234', at: '2026-12-11T10:00:00.000Z' }, ...extra });
const passedClaimable = async (t, cause, extra) => {
  const { hive, card } = await floor(t, [passedCard(extra)]);
  assert.equal(hive.routeReviewWait('c1', { cause }), 'pool');
  const c = card('c1');
  assert.equal(c.status, 'todo', JSON.stringify(c));
  assert.ok(!c.assignee);
  assert.equal(c.reviewPassed, undefined, JSON.stringify(c));
  assert.equal(poolWorkError(c), undefined);
};
test('card 920: tests-ready on a passed ownerless pool card leaves it claimable', (t) => passedClaimable(t, 'tests-ready', {}));
test('card 920: close-declined on a passed ownerless pool card leaves it claimable', (t) => passedClaimable(t, 'close-declined', { assignee: 'rvA' }));
test('card 920: close-refused on a passed ownerless pool card leaves it claimable', (t) => passedClaimable(t, 'close-refused', { assignee: 'god' }));
test('card 920: close-declined-late on a passed ownerless pool card leaves it claimable', (t) => passedClaimable(t, 'close-declined-late', { author: 'ghost' }));
test('card 920: review-passed-lost on a passed ownerless pool card leaves it claimable', (t) => passedClaimable(t, 'review-passed-lost', { assignee: 'rvB' }));

// Card 920 design review 1: Camp restarts between toPool's two patches. The first patch left the boss-held wait
// (review.by 'boss') and the passed review on a todo ownerless card; rerouteBareReviews (boot sweep) is not a valid wait
// for 'boss', so it must route the card to the pool again and clear the passed review.
test('card 920: a restart between the two toPool patches is healed by rerouteBareReviews', async (t) => {
  const { hive, card } = await floor(t, [passedCard({ status: 'todo', review: { by: 'boss', requestedAt: '2026-12-11T10:00:00.000Z' } })]);
  const r = hive.rerouteBareReviews();
  assert.deepEqual(r.routed.map((x) => x.route), ['pool'], JSON.stringify(r));
  const c = card('c1');
  assert.equal(c.review, undefined, JSON.stringify(c));
  assert.equal(c.reviewPassed, undefined, JSON.stringify(c));
  assert.equal(poolWorkError(c), undefined);
});

test('requeuePoolCard clears a stale reviewPassed so the pool can claim the card', async (t) => {
  const { hive, card } = await floor(t, [passedCard({ status: 'doing', assignee: 'rvA', assignment: 'pool' })]);
  hive.requeuePoolCard('c1', 'worker lost');
  const c = card('c1');
  assert.equal(c.reviewPassed, undefined, JSON.stringify(c));
  assert.ok(!c.assignee || poolWorkError(c) === undefined, JSON.stringify(c));
});
