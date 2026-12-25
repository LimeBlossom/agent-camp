'use strict';
// Card task-20261224195745-1002: a merge ask Camp holds (card 3961) never reaches Lime once Lime has approved
// the same merge at the same cost, a send-back drops it for good, and the Boss can withdraw their own ask.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { test, floor, makeRepos, commit, git, limeApprovalFor, BRANCH, TARGET, Q } = require('../test-support/approved-merge-fixture.cjs');

const { heldFloor, mergeAsks, ago, COST_Q, HIGHER, SAME, HOUR } = require('../test-support/held-ask-fixture.cjs');
const { needsLimeApproval } = loadTs('src/main/harnessFfMerge.ts');

test('Lime approved the cost after the held ask was written: no second ask, and the merge lands', async (t) => {
  const f = await heldFloor(t);
  f.answer('Approve', COST_Q);
  await f.drive();
  assert.equal(mergeAsks(f).length, 0, 'the held ask never reaches ASK ME');
  assert.equal(f.get().heldAsk, undefined);
  assert.equal(f.head(), f.tip, 'the approval carries the merge');
  assert.equal(f.get().status, 'done');
});

test('the cost rose after Lime approved it: the held ask still goes out, nothing merges', async (t) => {
  const f = await heldFloor(t, { tokens: SAME });
  f.answer('Approve', COST_Q);
  f.hive.patchTask('c', { tokens: HIGHER });
  await f.drive();
  assert.equal(mergeAsks(f).length, 1, 'Lime is asked');
  assert.equal(f.head(), f.before);
});

test('an approval older than the held ask does not answer it', async (t) => {
  const f = await heldFloor(t);
  f.answer('Approve', COST_Q);
  const held = f.get().heldAsk;
  f.hive.patchTask('c', { heldAsk: { ...held, since: new Date(Date.now() + HOUR).toISOString() } });
  await f.drive();
  assert.equal(mergeAsks(f).length, 1, 'the Boss asked something new after the yes');
  assert.equal(f.head(), f.before);
});

test('an approval of the cost alone does not lift a hold the Boss set', async (t) => {
  const f = await heldFloor(t, { card: { netHigherHeld: undefined } });
  f.answer('Approve', COST_Q);
  await f.drive();
  assert.equal(mergeAsks(f).length, 1);
  assert.equal(f.head(), f.before);
});

for (const answer of ['No', 'Smaller']) {
  test(`Lime answered "${answer}": the held ask is dropped and nothing ever merges`, async (t) => {
    const f = await heldFloor(t);
    f.answer(answer, COST_Q);
    await f.drive();
    await f.drive();
    assert.equal(mergeAsks(f).length, 0);
    assert.equal(f.get().heldAsk, undefined);
    assert.equal(f.head(), f.before);
    assert.equal(f.get().limeApproval, undefined);
  });
}

test('a send-back drops the held ask for good: a newer head does not bring it back', async (t) => {
  const f = await heldFloor(t, { card: { assignee: 'w1' } });
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', rework: { fixes: 'Fix the picker.', escalate: false } });
  assert.equal(out.ok, true, out.reason);
  assert.equal(f.get().heldAsk, undefined, 'dropped with the send-back itself');
  assert.match(JSON.stringify(f.hive.bossDigest()), /dropped your held merge ask/);
  // Nobody holds the card once the fix is in: the release would go out here.
  f.hive.patchTask('c', { assignee: '', status: 'todo' });
  commit(f.repos.wt, 'src/fix.txt', 'fixed\n');
  await f.drive();
  assert.equal(mergeAsks(f).length, 0);
});

test('Lime approved the merge itself after the ask was held: the held copy is dropped, not asked again', async (t) => {
  const f = await heldFloor(t);
  // What her answer to a merge ask leaves on the card: the approval, and the hold lifted.
  f.hive.patchTask('c', { approvalRequired: false, limeApproval: limeApprovalFor(f.get().heldAsk.action, new Date().toISOString(), 'higher') });
  await f.drive();
  assert.equal(mergeAsks(f).length, 0);
  assert.equal(f.get().heldAsk, undefined);
});

test('the cost rose after Lime approved the merge itself: the held ask still goes out', async (t) => {
  const f = await heldFloor(t);
  const approval = limeApprovalFor(f.get().heldAsk.action, ago(HOUR / 2), 'higher');
  f.hive.patchTask('c', { approvalRequired: false, limeApproval: approval });
  // A higher cost measured later holds the card again, stamped after the approval.
  f.hive.patchTask('c', { approvalRequired: true, netHigherHeld: true });
  await f.drive();
  assert.equal(mergeAsks(f).length, 1);
  assert.equal(f.head(), f.before);
});

test('while another approved run holds the repo, the approved ask stays held and merges on a later sweep', async (t) => {
  const f = await heldFloor(t);
  f.answer('Approve', COST_Q);
  f.hive.approvedRuns.set(f.repos.repo, { cardId: 'other', settled: Promise.resolve() });
  await f.hive.driveHeldAsk('c');
  assert.ok(f.get().heldAsk);
  assert.equal(mergeAsks(f).length, 0);
  f.hive.approvedRuns.delete(f.repos.repo);
  await f.drive();
  assert.equal(f.head(), f.tip);
});

test('reopening a closed card drops the ask it held', async (t) => {
  const f = await heldFloor(t, { card: { status: 'done' } });
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', status: 'todo' });
  assert.equal(out.ok, true, out.reason);
  assert.equal(f.get().heldAsk, undefined);
});

test('the Boss withdraws their own ask: no answer is recorded and the card stops waiting on Lime', async (t) => {
  const action = (tip, repos) => ({ type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: tip, q: Q });
  const repos = makeRepos(t);
  const tip = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const f = await floor(t, repos, { action: null, card: { status: 'todo', approveAction: action(tip, repos), humanQA: [{ q: Q, askedAt: ago(HOUR), askedBy: 'god-1' }] } });
  const before = f.head();
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', withdrawAsk: { reason: 'Lime already approved this' } });
  assert.equal(out.ok, true, out.reason);
  const ask = f.get().humanQA[0];
  assert.ok(ask.dismissedAt, 'the ask leaves ASK ME');
  assert.equal(ask.a, undefined, 'no answer is written for Lime');
  assert.equal(ask.answeredAt, undefined);
  assert.equal(f.get().approveAction, undefined);
  assert.equal(needsLimeApproval(f.get()), false);
  assert.match(String(f.get().notes), /Lime already approved this/);
  assert.doesNotMatch(JSON.stringify(f.bossMail()), /ASK DISMISSED/);
  // A late yes on the withdrawn ask (a stale phone) merges nothing and records nothing.
  f.hive.routeHumanAnswer('c', Q, 'good');
  await f.idle();
  assert.equal(f.head(), before);
  assert.equal(f.get().limeApproval, undefined);
});

test('the Boss withdraws a held ask of theirs before Lime sees it', async (t) => {
  const f = await heldFloor(t);
  f.answer('Approve', COST_Q);
  const out = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', withdrawAsk: { reason: 'asked already' } });
  assert.equal(out.ok, true, out.reason);
  assert.equal(f.get().heldAsk, undefined);
  await f.drive();
  assert.equal(mergeAsks(f).length, 0);
});

test('a withdraw is refused for a worker, without a reason, and with no ask of the Boss to take back', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { status: 'todo', humanQA: [{ q: Q, askedAt: ago(HOUR), askedBy: 'god-1' }] } });
  const patch = (sender, withdrawAsk) => f.hive.applyTaskMessage(sender, 'task-patch', { id: 'c', withdrawAsk });
  assert.equal(patch('w1', { reason: 'x' }).ok, false);
  assert.equal(patch('god-1', {}).ok, false);
  assert.equal(f.get().humanQA[0].dismissedAt, undefined);
  f.hive.patchTask('c', { humanQA: [{ q: Q, askedAt: ago(HOUR) }] });
  const none = patch('god-1', { reason: 'x' });
  assert.equal(none.ok, false, 'an ask the harness wrote is not the Boss\'s');
  assert.equal(f.get().humanQA[0].dismissedAt, undefined);
});
