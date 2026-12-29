'use strict';

// A card whose finished work ends in a question for Lime stays open until an ask is recorded and the Boss closes it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ID, computeWaitingOn, quiet, floor } = require('../test-support/reviewer-closeout-2441-fixture.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { queuedPoolCard } = require('../test-support/load-ts.cjs')('src/shared/poolCard.ts');
const { openBossHolds } = require('../test-support/load-ts.cjs')('src/shared/bossHold.ts');
const { reviewWait } = require('../test-support/load-ts.cjs')('src/shared/reviewWait.ts');
const { finishCard } = require('../test-support/load-ts.cjs')('src/main/workerTools.ts');
globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
let parseTasks;
try { ({ parseTasks } = require('../test-support/load-ts.cjs')('src/renderer/src/components/TasksKanban.tsx')); } finally { delete globalThis.window; }

const OWED = { question: 'Which roof colour?', options: ['red', 'blue'] };
const RESEARCH = { noBranch: true, card: { kind: 'research', steps: [{ title: 'write up', kind: 'research' }] } };
const OTHER = { id: 'task-ask', title: 'ask card', status: 'todo', assignee: 'w1', related: [ID] };

// The Boss's own ask, as the task-patch path stores it.
const ask = (over = {}) => ({ q: 'Roof: red or blue?', askedAt: new Date().toISOString(), askedBy: 'god-1', owedAsk: true, ...over });
const owedMail = (f) => f.inbox('god-1').filter((m) => JSON.stringify(m).includes(OWED.question));

async function accepted(t, { done = { owedQuestion: OWED }, report = {}, opts = RESEARCH } = {}) {
  const f = await floor(t, opts);
  f.done(done);
  await f.waitReview();
  f.report(f.accept(report));
  await f.settled(() => f.card().askHold || f.card().status === 'done', 'the accept');
  await quiet(f);
  return f;
}

// An ask with approveAction on it asks the reviewer how its review of the head ended.
function answeringReviewer(f) {
  const clean = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
  f.hive.setMergeReviewer({ reviewBranch: async () => clean, reviewStatus: () => ({ state: 'clean' }) });
}

// Review send-back 4: the harness's own merge ask, answered, is not the ask the card owes.
test('an approved merge ask does not stand in for the owed question', async (t) => {
  const f = await floor(t, { card: { approvalRequired: true } });
  answeringReviewer(f);
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  f.report(f.accept());
  // Camp writes no ask (card camp-merge-approvals-through-boss): the hold goes to the Boss, who asks with on_approve.
  await f.settled(() => f.card().approvalHandoff?.to, 'the approval hand-off');
  await quiet(f);
  const { type, repo, worktree, branch, target, head } = f.card().approvalHandoff.source;
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, humanQAAppend: { q: 'Merge the roof work?' }, approveAction: { type, repo, worktree, branch, target, head } });
  await quiet(f);
  const [merge] = f.card().humanQA;
  const reply = 'good';
  f.hive.patchTask(ID, { humanQA: [{ ...merge, a: reply, answeredAt: new Date().toISOString() }] });
  f.hive.routeHumanAnswer(ID, merge.q, reply);
  await quiet(f);
  // A close is a settled outcome too, so a regression fails on the assertions rather than at the runner's timeout.
  await f.settled(() => f.tip() !== f.base && (f.card().status === 'done' || f.card().askHold), 'the merge, then the hold');
  await quiet(f);
  assert.equal(f.card().approveAction, undefined);
  await assertHeld(f, { approval: 1 });
});

// The Boss words its own merge ask, and a mark sent in the body is not one Camp set.
test('a Boss merge ask never counts as the owed question, even once approveAction is cleared', async (t) => {
  const f = await accepted(t);
  answeringReviewer(f);
  const approveAction = { type: 'merge', repo: '/r', worktree: '/w', branch: 'b', target: 'main', head: 'a'.repeat(40) };
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, humanQAAppend: { q: 'Ship the roof work?', owedAsk: true }, approveAction });
  await quiet(f);
  const [entry] = f.card().humanQA;
  assert.equal(entry.owedAsk, undefined);
  f.hive.patchTask(ID, { approveAction: undefined, humanQA: [{ ...entry, a: 'good', answeredAt: new Date().toISOString() }] });
  await quiet(f);
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, status: 'done' });
  await quiet(f);
  assert.notEqual(f.card().status, 'done');
});

// The mark is set where the entry is built, from who sent it and what came with it, never from the body.
const { planTaskMessage } = require('../test-support/load-ts.cjs')('src/main/taskPatch.ts');
const PICK = { q: 'Roof: red or blue?', answers: ['red', 'blue'] };
for (const [who, over, extra, marked] of [
  ['a Boss ask', { sender: 'god-1', isBoss: true }, {}, true],
  ['a Boss tokens ask', { sender: 'god-1', isBoss: true }, { tokensAsk: true }, undefined],
  ['a Boss key ask', { sender: 'god-1', isBoss: true }, { answers: undefined, secret: 'apikey:openai' }, undefined],
  ['a harness ask sent with isBoss', { sender: 'harness', isBoss: true }, {}, undefined]
]) {
  test(`${who} is ${marked ? 'marked' : 'not marked, whatever the body says'}`, () => {
    const { answers, ...rest } = { ...PICK, ...extra };
    const qa = { ...rest, ...(answers ? { answers } : {}), ...(marked ? {} : { owedAsk: true }) };
    const p = planTaskMessage({ act: 'task-patch', tasks: [{ id: ID, title: 't', status: 'doing', assignee: 'w1', dependsOn: [] }], now: new Date().toISOString(), body: { id: ID, humanQAAppend: qa }, ...over });
    assert.ok(p.ok, p.reason);
    assert.equal(p.patch.humanQA[0].owedAsk, marked);
  });
}

test('an ask on a card the Boss creates is marked too', () => {
  const body = { id: 'task-new', title: 'Pick the roof colour', description: 'OBJECTIVE\nLime picks a roof colour.\n\nOUTPUT\nThe pick on the card.\n\nTESTS\nNone.\n\nBOUNDARIES\nNo code.', project: 'PokeCamp', kind: 'research', difficulty: 'easy', assignee: 'w1', humanQAAppend: PICK };
  const p = planTaskMessage({ act: 'task-create', tasks: [], now: new Date().toISOString(), body, sender: 'god-1', isBoss: true });
  assert.ok(p.ok, p.reason);
  assert.equal(p.card.humanQA[0].owedAsk, true);
});

test('a worker cannot send a marked ask', async (t) => {
  const f = await accepted(t);
  f.hive.patchTask(ID, { assignee: 'w1' });
  for (const body of [{ humanQAAppend: { ...PICK, owedAsk: true } }, { humanQA: [ask()] }]) f.hive.applyTaskMessage('w1', 'task-patch', { id: ID, ...body });
  await quiet(f);
  assert.ok(!(f.card().humanQA ?? []).some((e) => e.owedAsk));
  assert.notEqual(f.card().status, 'done');
});

for (const [name, sendBack] of [
  ['a Boss rework', (f) => f.hive.applyRework('god-1', { id: 'rw', from: 'god-1', to: 'w1', act: 'request', subject: 'Rework', body: 'fix it', rework: ID, escalate: false, timestamp: new Date().toISOString() })],
  ['a Boss todo patch', (f) => f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, status: 'todo' })]
]) {
  test(`${name} ends the hold, so the card is work again`, async (t) => {
    const f = await accepted(t);
    assert.equal(f.card().askHold, true);
    sendBack(f);
    await quiet(f);
    assert.equal(f.card().askHold, undefined);
    assert.deepEqual(computeWaitingOn(f.card(), f.ledger()), []);
    assert.notEqual(f.card().status, 'done');
  });
}

// Camp never closes a held card itself: it stays open until the Boss sends the normal close.
async function assertBossCloses(f) {
  await quiet(f);
  assert.notEqual(f.card().status, 'done', 'Camp does not close the card itself');
  assert.equal(f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, status: 'done' }).ok, true, 'the Boss close is taken');
  await quiet(f);
  assert.equal(f.card().status, 'done');
}

async function assertHeld(f, { approval = 0 } = {}) {
  assert.notEqual(f.card().status, 'done', 'the card stays open');
  assert.equal(f.card().askHold, true);
  // Finished work must not be claimable again, even once its review and merge marks are gone.
  assert.equal(queuedPoolCard({ ...f.card(), assignment: 'pool', assignee: '', reviewPassed: undefined }), false, 'the pool leaves a held card alone');
  const mail = owedMail(f);
  assert.equal(mail.length, 1, 'the Boss is mailed once');
  // The Boss's own refused patch is answered; nothing else about the card may reach it.
  const sent = f.bossMail().filter((m) => !m.subject.startsWith('task-patch refused'));
  assert.equal(sent.filter((m) => m.bossKind === 'approval-hold').length, approval, 'approval mails');
  const others = sent.filter((m) => m.bossKind !== 'approval-hold');
  assert.deepEqual(others.map((m) => m.subject), mail.map((m) => m.subject), 'the hold sends no other mail');
  assert.equal(mail[0].bossKind, 'owed-question');
  for (const s of [ID, 'red', 'blue']) assert.ok(mail[0].body.includes(s), 'the mail names ' + s);
}

test('an accepted card with an owed question stays open and mails the Boss once', async (t) => {
  const f = await accepted(t);
  await assertHeld(f);
  f.hive.patchTask(ID, { status: 'done' });
  await quiet(f);
  await assertHeld(f);
});

test('an ask on the card keeps it open until Lime answers', async (t) => {
  const f = await accepted(t);
  await assertHeld(f);
  const q = ask();
  f.hive.patchTask(ID, { humanQA: [q] });
  await quiet(f);
  assert.equal(boss(f, { status: 'done' }).ok, false, 'closing would hide the ask from Lime');
  assert.notEqual(f.card().status, 'done');
  f.hive.patchTask(ID, { humanQA: [{ ...q, a: 'red', answeredAt: new Date().toISOString() }] });
  await assertBossCloses(f);
  assert.ok(!f.card().bossTriage);
});

test('an ask on a related card counts', async (t) => {
  const f = await accepted(t);
  f.hive.writeTasks([...f.ledger(), OTHER]);
  f.hive.patchTask(ID, { related: [OTHER.id] });
  assert.notEqual(f.card().status, 'done', 'a related card with no ask does not count');
  f.hive.patchTask(OTHER.id, { humanQA: [ask()] });
  await assertBossCloses(f);
});

test('an answered ask from before the question was owed does not count', async (t) => {
  const old = ask({ askedAt: '2020-01-01T00:00:00.000Z', a: 'yes' });
  const f = await accepted(t, { opts: { ...RESEARCH, card: { ...RESEARCH.card, humanQA: [old] } } });
  await assertHeld(f);
});

test('the reviewer can name a question the done left out', async (t) => {
  const f = await accepted(t, { done: {}, report: { owedQuestion: OWED } });
  await assertHeld(f);
});

test('a merged card with an owed question stays open', async (t) => {
  const f = await accepted(t, { opts: {} });
  await f.settled(() => f.tip() !== f.base, 'the merge');
  await quiet(f);
  await assertHeld(f);
});

// The Boss answers it between the done and the accept; the reviewer then words the same question its own way.
for (const [how, answer] of [['asked', (f) => { f.hive.writeTasks([...f.ledger(), OTHER]); f.hive.patchTask(OTHER.id, { humanQA: [ask()] }); }], ['settled', (f) => boss(f, settle('already ruled'))]]) {
  test(`a question ${how} before the accept stays answered when the reviewer rewords it`, async (t) => {
    const f = await floor(t, RESEARCH);
    f.done({ owedQuestion: OWED });
    await f.waitReview();
    answer(f);
    f.report(f.accept({ owedQuestion: { question: 'Red or blue for the roof?', options: ['red', 'blue'] } }));
    await f.settled(() => f.card().askHold || f.card().status === 'done', 'the accept');
    await quiet(f);
    assert.equal(f.card().status, 'done');
    assert.deepEqual(f.bossMail(), []);
    assert.equal(f.card().owedQuestion.question, OWED.question);
  });
}

test('a card with no owed question closes as before', async (t) => {
  const f = await accepted(t, { done: {} });
  assert.equal(f.card().status, 'done');
  assert.deepEqual(f.bossMail(), []);
});

test('Lime may close it himself', async (t) => {
  const f = await accepted(t);
  assert.equal(f.hive.patchTask(ID, { status: 'done' }, { actor: 'lime' }), true);
});

test('finish_card refuses a malformed owed question', async () => {
  const r = await finishCard({ cardId: 'task-x', brief: 'b', summary: 's', owedQuestion: { question: 'q' } }, {});
  assert.match(r.content[0].text, /at least two options/);
});

const boss = (f, body) => f.hive.applyTaskMessage('god-1', 'task-patch', { id: ID, ...body });
const settle = (reason) => ({ owedQuestionSettled: { reason } });
const notes = (f) => [f.card().notes].flat().join('\n');

test('the Boss settles it with a reason, then closes the held card', async (t) => {
  const f = await accepted(t);
  await assertHeld(f);
  assert.match(owedMail(f)[0].body, /owedQuestionSettled/);
  boss(f, settle('Lime ruled red last week'));
  await assertBossCloses(f);
  assert.match(notes(f), /Lime ruled red last week/);
  assert.ok(!f.card().bossTriage);
});

test('an empty settle reason is refused and the card stays held', async (t) => {
  const f = await accepted(t);
  assert.equal(boss(f, settle('  ')).ok, false);
  await quiet(f);
  await assertHeld(f);
});

test('a worker or the reviewer cannot settle it', async (t) => {
  const f = await accepted(t);
  for (const sender of ['w1', 'sprig']) {
    assert.equal(f.hive.applyTaskMessage(sender, 'task-patch', { id: ID, ...settle('mine') }).ok, false);
  }
  await quiet(f);
  await assertHeld(f);
});

// Review send-back 6: a Boss ruling ends a bossTriage (card 519), so the wait cannot rest on that field.
for (const [name, line] of [['note', { notesAppend: 'will ask Lime tonight' }], ['brief line', { briefAppend: 'will ask Lime tonight' }], ['triageResolved', { triageResolved: true }]]) {
  test(`the Boss's ${name} leaves a held card waiting`, async (t) => {
    const f = await accepted(t);
    assert.equal(boss(f, line).ok, true);
    await quiet(f);
    await assertHeld(f);
    assert.deepEqual(computeWaitingOn(f.card(), f.ledger()).map((w) => w.kind), ['boss-triage']);
    assert.deepEqual(openBossHolds(f.ledger()).map((h) => [h.id, h.waitingOn]), [[ID, 'boss']]);
    assert.equal(reviewWait({ ...f.card(), review: { by: 'sprig' } }, f.ledger(), [])?.kind, 'boss-review', 'with a review stamp left on it');
    const [shown] = parseTasks({ tasks: f.ledger() }).filter((c) => c.id === ID);
    assert.deepEqual(computeWaitingOn(shown, f.ledger()).map((w) => w.kind), ['boss-triage'], 'the kanban card shows it');
  });
}

test('once the Boss has asked, the held card waits on Lime', async (t) => {
  const f = await accepted(t);
  f.hive.patchTask(ID, { humanQA: [ask()] });
  await quiet(f);
  assert.deepEqual(openBossHolds(f.ledger()).map((h) => [h.id, h.waitingOn]), [[ID, 'lime']]);
});

test('the Boss dropping a held card with merge:false is not held', async (t) => {
  const f = await accepted(t);
  await assertHeld(f);
  boss(f, { status: 'done', merge: false });
  assert.equal(f.card().status, 'done');
  assert.ok(!f.card().askHold);
});

// Merge review of 066c4dec: three ways a held card still closed with no ask.

test('a merge:false the harness stored on a no-repo done does not count as the Boss dropping the card', async () => {
  const { hive, store, home } = memoryHive();
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'r1', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'card-1', title: 'Research', assignee: 'w1', status: 'doing', kind: 'research', dependsOn: [], createdAt: '2026-12-09T00:00:00.000Z' }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  store.mkdirp(path.join(outbox, '.sent'));
  store.writeText(path.join(outbox, 'done-card-1.json'), JSON.stringify({ to: 'boss', act: 'done', cardId: 'card-1', subject: 'card-1 done', body: 'finished', noRepo: true, owedQuestion: OWED }));
  hive.drainOutboxes(path.join(home, 'hive', 'agents'));
  const card = () => hive.ledgerTasks().find((c) => c.id === 'card-1');
  assert.equal(card().merge, false, 'the harness stored merge:false');
  const out = hive.applyTaskMessage('god', 'task-patch', { id: 'card-1', status: 'done' });
  assert.equal(out.ok, false);
  assert.match(out.reason, /Which roof colour\?/);
  assert.notEqual(card().status, 'done', 'the card stays open');
});

test('the Dispatcher cannot settle it', async (t) => {
  const f = await accepted(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'md-owed-pichu-'));
  t.after(() => rmTree(cwd));
  await f.hive.ensureAgent({ id: 'pichu', name: 'Pichu', provider: 'claude', cwd, isDispatcher: true });
  assert.equal(f.hive.applyTaskMessage('pichu', 'task-patch', { id: ID, ...settle('mine') }).ok, false);
  await quiet(f);
  await assertHeld(f);
});

test("a needs_boss report's owed question is kept, and holds the Boss's close", async (t) => {
  const f = await floor(t, RESEARCH);
  f.done();
  await f.waitReview();
  f.report(f.accept({ owedQuestion: OWED, needs_boss: { reason: 'this overlaps card 2450 scope' } }));
  await f.settled(() => f.bossMail().length > 0, 'the needs_boss mail');
  await quiet(f);
  assert.equal(f.card().owedQuestion?.question, OWED.question);
  boss(f, { status: 'done' });
  await quiet(f);
  assert.notEqual(f.card().status, 'done');
  assert.equal(owedMail(f).length, 1);
});

// A check card's question belongs to the card waiting on it: closing the check would start that card without the pick.
const PARENT = { id: 'task-parent', title: 'layout pick', status: 'todo', assignee: 'w1', dependsOn: [ID] };

async function checkWithParent(t) {
  const f = await floor(t, RESEARCH);
  f.hive.writeTasks([...f.ledger(), PARENT]);
  f.done({ owedQuestion: OWED });
  await f.waitReview();
  f.report(f.accept());
  await f.settled(() => f.card().askHold || f.card().status === 'done', 'the accept');
  await quiet(f);
  f.waits = () => computeWaitingOn(f.card(PARENT.id), f.ledger()).map((w) => w.kind);
  await assertHeld(f);
  assert.ok(owedMail(f)[0].body.includes(PARENT.id), 'the mail names the waiting card');
  assert.deepEqual(f.waits(), ['card'], 'the parent waits on the check');
  return f;
}

test('an ask on a card that depends on it lets the Boss close the card, and that card then waits on Lime', async (t) => {
  const f = await checkWithParent(t);
  f.hive.patchTask(PARENT.id, { humanQA: [ask()] });
  await assertBossCloses(f);
  await quiet(f);
  assert.deepEqual(f.waits(), ['lime']);
});

test('asked on the check card itself, it stays open until answered while another card depends on it', async (t) => {
  const f = await checkWithParent(t);
  const q = ask();
  f.hive.patchTask(ID, { humanQA: [q] });
  await quiet(f);
  assert.equal(boss(f, { status: 'done' }).ok, false, 'closing would start the parent without the pick');
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.waits().includes('card'));
  f.hive.patchTask(ID, { humanQA: [{ ...q, a: 'red', answeredAt: new Date().toISOString() }] });
  await assertBossCloses(f);
});
