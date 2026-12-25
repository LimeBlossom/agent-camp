'use strict';

// Card 795, Boss ruling 12-24: Camp never closes a card because an ask was recorded, answered or settled. A card that
// owes Lime a question stays open until the Boss closes it through the normal close, which merges as it does today.

const test = require('node:test');
const assert = require('node:assert/strict');
const { floor, quiet, ID, BRANCH, TARGET, git } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const { openBossHolds } = require('../test-support/load-ts.cjs')('src/shared/bossHold.ts');

const OWED = { question: 'Which roof colour?', options: ['red', 'blue'] };
const RESEARCH = { noBranch: true, card: { kind: 'research', steps: [{ title: 'write up', kind: 'research' }] } };
const ASK = { humanQAAppend: { q: 'Roof: red or blue?', answers: OWED.options } };
const boss = (f, body, id = ID) => f.hive.applyTaskMessage('god-1', 'task-patch', { id, ...body });
const close = (f) => boss(f, { status: 'done' });
const owedMails = (f) => f.bossMail().filter((m) => m.bossKind === 'owed-question');
const hold = (f) => openBossHolds(f.ledger()).find((h) => h.id === ID);
const unmerged = (f) => git('-C', f.repo, 'log', '--format=%s', TARGET + '..' + BRANCH);
const stored = (f) => { const { updatedAt: _at, ...card } = f.card(); return card; };
// Lime answers the way the phone does: the answer saved, then routed.
function limeAnswers(f, a, id = ID) {
  const qa = f.card(id).humanQA;
  const e = qa.at(-1);
  f.hive.patchTask(id, { humanQA: [...qa.slice(0, -1), { ...e, a, answeredAt: new Date().toISOString() }] }, { actor: 'lime' });
  f.hive.routeHumanAnswer(id, e.q, a);
}
function assertRefusedWhole(f, out, before, names = [OWED.question, ...OWED.options, 'owedQuestionSettled', 'Ask Lime'], tip = f.base) {
  assert.equal(out.ok, false, 'the close is refused');
  for (const s of names) assert.ok(String(out.reason).includes(s), 'the refusal names ' + s + ': ' + out.reason);
  assert.deepEqual(stored(f), before, 'nothing in the patch was applied');
  assert.equal(f.tip(), tip, 'nothing merged');
}
async function accepted(t, opts, report = {}) {
  const f = await floor(t, opts);
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  f.report(f.accept(report));
  await quiet(f);
  return f;
}

// Review round 8, finding 1: the reviewer leaves the close to the Boss, so the branch is unmerged at the Boss's close.
const WAYS_OUT = {
  'the Boss settles it': async (f) => {
    assert.equal(boss(f, { owedQuestionSettled: { reason: 'ruled already' } }).ok, true);
  },
  'Lime answers the ask': async (f) => {
    assert.equal(boss(f, ASK).ok, true);
    await quiet(f);
    // An open ask on an unmerged card is refused as a pending approval before the owed question is looked at.
    assertRefusedWhole(f, close(f), stored(f), []);
    limeAnswers(f, 'red');
  }
};
for (const [way, run] of Object.entries(WAYS_OUT)) {
  test('an unmerged branch with an owed question: the close is refused, ' + way + ', then the same close merges and closes', async (t) => {
    const f = await accepted(t, {}, { needs_boss: { reason: 'the Boss rules on the roof art before this lands' } });
    assert.notEqual(unmerged(f), '', 'the branch is not on the target yet');
    const before = stored(f);
    assertRefusedWhole(f, close(f), before);
    await quiet(f);
    assert.deepEqual(stored(f), before, 'the refused close left no hold or mail state behind');
    assert.equal(owedMails(f).length, 0, 'the refusal is the notice');
    await run(f);
    await quiet(f);
    assert.notEqual(f.card().status, 'done', 'Camp does not close the card itself');
    assert.equal(f.tip(), f.base, 'and merges nothing by itself');
    assert.equal(close(f).ok, true, 'the same close is taken');
    await quiet(f);
    assert.equal(f.card().status, 'done');
    assert.notEqual(f.tip(), f.base, 'the target moved');
    assert.equal(unmerged(f), '', 'the branch is on the target');
  });
}

test('the same unmerged close with no owed question merges and closes as today', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ needs_boss: { reason: 'the Boss rules on the roof art before this lands' } }));
  await quiet(f);
  assert.equal(close(f).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
  assert.equal(unmerged(f), '');
});

test('a settle sent with the close passes in one patch', async (t) => {
  const f = await accepted(t, {}, { needs_boss: { reason: 'your call' } });
  assert.equal(boss(f, { status: 'done', owedQuestionSettled: { reason: 'ruled already' } }).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
  assert.equal(unmerged(f), '');
});

test('an accept with a branch merges, stays open and mails once; the Boss closes it after Lime answers', async (t) => {
  const f = await accepted(t, {});
  assert.equal(unmerged(f), '', 'the accepted branch merged');
  const merged = f.tip();
  assert.notEqual(merged, f.base);
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.card().review, undefined, 'the review is over');
  assert.equal(f.card().reviewHistory.at(-1).verdict, 'accept', 'the verdict is written');
  assert.equal(owedMails(f).length, 1);
  assert.match(owedMails(f)[0].body, /Ask Lime, then close the card/);
  assert.match(hold(f).reason, /owes Lime a question/);
  assert.equal(boss(f, ASK).ok, true);
  await quiet(f);
  assert.equal(hold(f).waitingOn, 'lime');
  assertRefusedWhole(f, close(f), stored(f), [OWED.question, 'owedQuestionSettled', 'Lime has not answered'], merged);
  const workerMail = f.inbox('w1').length;
  limeAnswers(f, 'red');
  await quiet(f);
  assert.notEqual(f.card().status, 'done', 'Camp does not close the card on the answer');
  assert.equal(f.card().askHold, true);
  assert.equal(hold(f).waitingOn, 'boss');
  assert.match(hold(f).reason, /ready/);
  assert.equal(f.inbox('god-1').filter((m) => m.bossKind === 'human-answer').length, 1, 'the answer mail is the wake');
  assert.equal(owedMails(f).length, 1, 'no second owed-question mail');
  assert.equal(f.inbox('w1').length, workerMail, 'the finished worker is not mailed');
  assert.equal(close(f).ok, true);
  await quiet(f);
  assert.deepEqual([f.card().status, f.card().askHold, f.tip()], ['done', undefined, merged]);
});

test('a research card stays open after its ask is recorded on a related card, until the Boss closes it', async (t) => {
  const f = await accepted(t, RESEARCH);
  assert.equal(owedMails(f).length, 1);
  f.hive.writeTasks([...f.ledger(), { id: 'task-ask', title: 'ask card', status: 'todo', assignee: 'w1', related: [ID], dependsOn: [] }]);
  assert.equal(boss(f, ASK, 'task-ask').ok, true);
  await quiet(f);
  assert.notEqual(f.card().status, 'done', 'Camp does not close the card on the ask');
  assert.match(hold(f).reason, /ready/);
  assert.equal(close(f).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
  assert.equal(owedMails(f).length, 1);
});

test('a settled question shows the held card as ready, and Camp still leaves the close to the Boss', async (t) => {
  const f = await accepted(t, RESEARCH);
  assert.equal(boss(f, { owedQuestionSettled: { reason: 'Lime ruled red last week' } }).ok, true);
  await quiet(f);
  assert.notEqual(f.card().status, 'done');
  assert.match(hold(f).reason, /ready/);
  assert.equal(close(f).ok, true);
  await quiet(f);
  assert.equal(f.card().status, 'done');
});

// Review round 8, finding 2: the related card with the open ask is superseded and the ask cannot move.
test('an ask Camp dismissed because its card was superseded is not Lime dismissing it', async (t) => {
  const f = await floor(t, RESEARCH);
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  const other = (id, status) => ({ id, title: id, status, assignee: 'w1', dependsOn: [], createdAt: new Date().toISOString() });
  f.hive.writeTasks([...f.ledger(), { ...other('task-ask', 'todo'), related: [ID] }, other('task-new', 'doing')]);
  assert.equal(boss(f, ASK, 'task-ask').ok, true);
  await quiet(f);
  assert.equal(boss(f, { supersededBy: 'task-new' }, 'task-ask').ok, true);
  await quiet(f);
  const [dropped] = f.card('task-ask').humanQA;
  assert.ok(dropped.dismissedAt && dropped.supersededBy, 'Camp marks its own dismissal');
  assert.equal(f.card('task-new').humanQA, undefined, 'the ask could not move');
  f.report(f.accept());
  await quiet(f);
  assert.notEqual(f.card().status, 'done', 'the roof question was never put to Lime');
  assert.equal(f.card().askHold, true);
  assert.equal(owedMails(f).length, 1);
  assert.equal(close(f).ok, false);
});
