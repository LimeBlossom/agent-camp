'use strict';

// Card 734, second half: what ends or holds a waiting merge (card.mergeWait), and the declines and send-backs that left
// a card parked or in the name of an archived worker, so nobody could finish it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { ID, A, floor, pooled, orphan, heldByW1, mailText, quiet, dirty, clean, replays, declines, set, restart, beat, landed, waiting, waits, ended, landsNothing } = require('../test-support/merge-wait-floor.cjs');
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');
const { handleWorkerToolCall } = loadTs('src/main/workerTools.ts');

const NOW = () => new Date().toISOString();
const TOMORROW = () => new Date(Date.now() + 24 * 3600000).toISOString();
const SEND_BACK = { fixes: 'Guard the empty file.', escalate: false };
const ASK = { subject: 'Send a fresh done', body: 'Run the tests again and send a fresh done.' };
const DECLINE = { cause: 'merge', repo: 'r', branch: A, target: 'main', reason: 'merge conflict in src/a.txt', cardId: ID };
const archive = (f, id) => { const reg = f.hive.registry(); reg.agents[id].archived = true; fs.writeFileSync(path.join(f.hive.root(), 'registry.json'), JSON.stringify(reg)); };
const rework = async (f) => { const r = f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, rework: SEND_BACK }); await quiet(f); assert.equal(r?.ok, true, r?.reason); };
const park = async (f) => { f.bossPatch({ waitingOn: { kind: 'date', until: TOMORROW() } }); await quiet(f); assert.equal(f.card().workerWait?.kind, 'date', 'parked'); };
const accepted = async (f) => { f.holdReplay(); f.report(f.accept()); await f.until(() => !!f.card().reviewPassed, 'the accept to land'); await quiet(f); };

test('every write that ends the accept ends its waiting merge', async (t) => {
  const f = await waiting(t);
  const stored = f.card();
  for (const [name, write] of [
    ['review cleared', { review: undefined }],
    ['accept cleared', { reviewPassed: undefined }],
    ['accept of another head', { reviewPassed: { ...stored.reviewPassed, head: f.base0 } }],
    ['held for the Boss', { bossTriage: { at: NOW(), reason: 'decide' } }],
    ['closed', { status: 'done' }]
  ]) {
    set(f, { ...stored, bossTriage: undefined });
    waits(f);
    set(f, write);
    ended(f, name);
  }
});

for (const [name, own] of [['pooled', {}], ['assigned', { assignee: 'w1', assignment: 'manual' }]]) {
  test(`a send-back ends the waiting merge on a pooled and on an assigned card (${name})`, async (t) => {
    const f = await waiting(t);
    set(f, own);
    waits(f);
    await rework(f);
    ended(f);
    assert.equal(f.card().status, 'todo');
    await landsNothing(f);
  });
}

for (const [name, move] of [
  ['a card move', (f) => f.hive.cardMove(ID, 'Rebuild it.', { assignee: 'w1' })],
  ['a fresh done ask', (f) => f.hive.askForFreshDone(ID, 'w1', ASK)],
  ['a fresh done ask on a card that names nobody', (f) => { orphan(f); return f.hive.askForFreshDone(ID, 'w1', ASK); }]
]) {
  test(`a card move and a fresh done ask end the waiting merge (${name})`, async (t) => {
    const f = await waiting(t);
    assert.equal(move(f), true);
    await quiet(f);
    ended(f);
    heldByW1(f);
    await landsNothing(f);
  });
}

test('an open ask to Lime holds a waiting merge', async (t) => {
  const f = await waiting(t);
  const ask = { q: 'Which name reads better, A or B?', askedAt: NOW(), answers: ['A', 'B'] };
  set(f, { humanQA: [ask] });
  await landsNothing(f);
  waits(f);
  assert.deepEqual(f.card().humanQA, [ask], 'the ask is untouched');
});

test('a parked card keeps its waiting merge and its done author, and lands after the park ends', async (t) => {
  const f = await waiting(t);
  await park(f);
  await landsNothing(f);
  waits(f);
  f.bossPatch({ waitingOn: null, notesAppend: 'The date no longer matters.' });
  await quiet(f);
  assert.equal(f.card().workerWait, undefined);
  await beat(f);
  await landed(f, f.head0);
  assert.equal(f.card().assignee, 'w1', 'the closed card names the author of the done');
});

test('a backlogged card holds its waiting merge', async (t) => {
  const f = await waiting(t);
  set(f, { backloggedAt: NOW() });
  await landsNothing(f);
  waits(f);
  set(f, { backloggedAt: undefined });
  await beat(f);
  await landed(f, f.head0);
});

for (const [name, hold] of [
  ['held for triage', (f) => f.hive.patchTask(ID, { bossTriage: { at: NOW(), reason: 'decide' } })],
  ['routed back', (f) => f.hive.routeBossHold(ID, 'tests-head', { reason: 'the held head is tests only' })]
]) {
  test(`a Boss hold ends the waiting merge (${name})`, async (t) => {
    const f = await waiting(t);
    assert.equal(hold(f), true);
    ended(f);
    await landsNothing(f);
  });
}

test('a waiting card the Boss reassigns does not merge behind its new holder', async (t) => {
  const f = await waiting(t);
  f.bossPatch({ assignee: 'w2' });
  await quiet(f);
  assert.equal(f.card().assignee, 'w2');
  ended(f, 'the assignment ended the review, and the wait with it');
  await landsNothing(f);
  assert.equal(f.card().assignee, 'w2');
});

// Lime's answer on a waiting card: with a merge action the approved merge takes over, a plain yes changes nothing, and
// anything else stops the merge until the Boss has read it.
const Q = '**Merge task a?**\n\nIt adds one file.';
const answer = async (f, a, card = {}) => {
  if (card.approveAction) f.hive.setMergeReviewer(undefined); // the head is accepted, so the approved merge needs no model review
  const askedAt = new Date(Date.now() - 60000).toISOString();
  set(f, { humanQA: [{ q: Q, askedAt, answers: 'yes_no' }], ...card });
  waits(f);
  set(f, { humanQA: [{ q: Q, askedAt, answers: 'yes_no', a, answeredAt: NOW() }] });
  f.hive.routeHumanAnswer(ID, Q, a);
};
const mergeAsk = (f) => ({ approvalRequired: true, approveAction: { type: 'merge', repo: f.repo, worktree: f.wts[A], branch: A, target: 'main', head: f.head0, q: Q, askedAt: NOW() } });

test('a yes from Lime lets the waiting merge go on', async (t) => {
  const f = await waiting(t);
  await answer(f, 'yes');
  await quiet(f);
  waits(f);
  clean(f);
  await beat(f);
  await landed(f, f.head0);
});

test('an answer from Lime that is not a yes stops the waiting merge', async (t) => {
  const f = await waiting(t);
  await answer(f, 'no, the file name is wrong');
  await quiet(f);
  ended(f);
  assert.equal(f.card().reviewPassed, undefined, 'the accept is over');
  assert.match(String(f.card().bossTriage?.reason), /the file name is wrong/);
  assert.match(f.bossText(), /the file name is wrong/);
  await landsNothing(f);
  await restart(f);
  assert.equal(f.tip(), f.base0, 'a restart merges nothing either');
});

test('a yes on a merge ask hands the waiting merge to the approved merge', async (t) => {
  const f = await waiting(t);
  const before = await replays(f);
  clean(f);
  await answer(f, 'yes', mergeAsk(f));
  ended(f, 'one merger');
  await beat(f);
  await f.hive.approvedRunsIdle();
  await landed(f, f.head0);
  assert.equal(await replays(f), before, 'the beat replayed nothing');
});

test('an approved merge on a dirty main tree is held and retried by the scan', async (t) => {
  const f = await waiting(t);
  await answer(f, 'yes', mergeAsk(f));
  await f.hive.approvedRunsIdle();
  await quiet(f);
  ended(f);
  assert.ok(f.card().approveAction?.infraHold, 'the approved merge holds itself');
  assert.equal(f.tip(), f.base0);
  clean(f);
  await f.hive.retryInfraHolds(Date.now() + 24 * 3600000);
  await f.hive.approvedRunsIdle();
  await landed(f, f.head0);
});

// A PokeCamp close whose merge declines leaves the card open; any other repo's close stands and the Boss merges by hand.
const close = async (f) => { f.bossPatch({ status: 'done', result: 'Merge it.\nnode --test test/ok.test.cjs: 1 passed, 0 failed' }); await quiet(f); };

test('a refused Boss close leaves the waiting merge in place', async (t) => {
  const f = await waiting(t, { project: 'PokeCamp' });
  const before = await replays(f);
  await close(f);
  const c = f.card();
  assert.equal(c.status, 'todo');
  assert.equal(c.reviewPassed?.head, f.head0, 'the accept is kept');
  assert.match(f.bossText(), /not advanced/, 'the Boss hears why');
  waits(f);
  assert.doesNotMatch(String(c.notes), /back to you/, 'no worker is asked for anything');
  clean(f);
  await beat(f);
  assert.equal(await replays(f), before + 1, 'the retry still runs');
});

// Only an accept can wait for a clean tree. Without one that covers the head, the declined close is its worker's to
// resend: the ended review must not come back, or the ownerless card goes to any free worker.
test('a dirty close decline before any accept leaves the card with its worker', async (t) => {
  const f = await pooled(t, { project: 'PokeCamp' });
  dirty(f);
  await close(f);
  assert.ok(await declines(f) > 0, 'the close met the dirty file');
  ended(f, 'nothing accepted waits');
  heldByW1(f);
});

test('a dirty close decline on an accept of another head leaves the card with its worker', async (t) => {
  const f = await waiting(t, { project: 'PokeCamp' });
  set(f, { reviewPassed: { ...f.card().reviewPassed, head: f.base0 } });
  const before = await declines(f);
  await close(f);
  assert.ok(await declines(f) > before, 'the close met the dirty file');
  ended(f, 'the accept does not cover the head');
  heldByW1(f);
});

test('a Boss close that stands ends the waiting merge', async (t) => {
  const f = await waiting(t);
  await close(f);
  assert.equal(f.isDone(), true);
  ended(f);
  await landsNothing(f);
});

test('a decline for an archived sender returns the accepted card to the pool', async (t) => {
  const f = await pooled(t);
  await accepted(f);
  archive(f, 'w1');
  f.hive.declineToCard(DECLINE, 'w1', '');
  await quiet(f);
  const c = f.card();
  assert.deepEqual({ status: c.status, assignee: c.assignee || '', assignment: c.assignment, review: c.review, reviewPassed: c.reviewPassed }, { status: 'todo', assignee: '', assignment: 'pool', review: undefined, reviewPassed: undefined });
  assert.match(String(c.notes), /merge conflict in src\/a\.txt/, 'the decline is its fix list');
  assert.equal(queuedPoolCard(c), true, 'any worker can claim it');
  assert.doesNotMatch(mailText(f, 'w1'), /merge conflict/, 'nobody reads that inbox');
});

test('a decline on a parked card ends the park and names its holder', async (t) => {
  const f = await pooled(t);
  await accepted(f);
  await park(f);
  f.hive.declineToCard(DECLINE, 'w1', '');
  await quiet(f);
  assert.equal(f.card().workerWait, undefined);
  heldByW1(f);
  assert.match(String(f.card().notes), /park/i);
});

test('a rework on a parked card ends the park', async (t) => {
  const f = await pooled(t);
  await park(f);
  await rework(f);
  const c = f.card();
  assert.equal(c.workerWait, undefined);
  assert.equal(c.status, 'todo');
  assert.ok(c.assignee === 'w1' || queuedPoolCard(c), 'its worker holds it or any worker can claim it');
  assert.match(String(c.notes), /park/i);
});

test('a refused card with no owner prints nobody', async (t) => {
  const f = await floor(t, { typed: true });
  set(f, { assignee: '', assignment: 'pool' });
  await f.hive.flushWrites();
  const r = await handleWorkerToolCall('patch_my_card', { id: ID, notesAppend: 'x' }, { hiveRoot: f.hive.root(), agentId: 'w1', cwd: f.wts[A], outboxDir: path.join(f.hive.root(), 'agents', 'w1', 'outbox') });
  assert.match(JSON.stringify(r), /belongs to nobody, not you/);
});
