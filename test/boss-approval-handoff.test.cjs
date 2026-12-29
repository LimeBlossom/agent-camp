'use strict';

// camp-merge-approvals-through-boss: Camp never writes an approval ask to Lime. An approval hold becomes one Boss mail
// (bossKind 'approval-hold'), tracked on card.approvalHandoff; the Boss writes the ask with ask_lime on_approve.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { handedOffWait } = loadTs('src/shared/settleHandoff.ts');
const { until } = require('../test-support/wait.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { approveReplyLine } = loadTs('src/main/approvedMerge.ts');
const { sortAsksByPriority } = loadTs('src/shared/askPriority.ts');
const { classifyBossMail } = loadTs('src/shared/bossLane.ts');
const { renderableRepo, toolDescriptionGrows } = require('../test-support/renderable-repo.cjs');

const { logRows } = require('../test-support/hive-log.cjs');
const { withCost } = loadTs('src/main/askCost.ts');

const ID = 'task-20261223000000-900';
const NOW = '2026-12-23T15:00:00.000Z';
const HEAD = 'a'.repeat(40);
const HEAD2 = 'b'.repeat(40);
const REASON = "the card needs Lime's approval";
const TOKENS = { net: 'higher', adds: 'one extra wake per ask +120', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const GROWN = { ...TOKENS, adds: 'two extra wakes per ask +900' };
const passed = (head = HEAD) => ({ repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head, step: 1 });

async function floor(t, extra = {}, { boss = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-handoff-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  if (boss) await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'ivysaur', name: 'Ivysaur', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([{ id: ID, title: 'Grookey trims the wake prompt', description: 'Trim the wake prompt.', status: 'doing', assignee: 'bulbasaur', project: 'PokeCamp', approvalRequired: true, reviewPassed: passed(), dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', brief: 'b', ...extra }]);
  return api(hive, home);
}

function api(hive, home) {
  const card = () => hive.tasks().tasks.find((x) => x.id === ID);
  const inboxDir = (who) => path.join(home, 'hive', 'agents', who, 'inbox');
  const read = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : []);
  const mails = (who = 'god') => [...read(inboxDir(who)), ...read(path.join(inboxDir(who), '.done'))].filter((m) => m.bossKind === 'approval-hold');
  const fileInbox = (who = 'god') => {
    const done = path.join(inboxDir(who), '.done');
    fs.mkdirSync(done, { recursive: true });
    for (const f of fs.readdirSync(inboxDir(who)).filter((n) => n.endsWith('.json'))) fs.renameSync(path.join(inboxDir(who), f), path.join(done, f));
  };
  const open = () => (card().humanQA ?? []).filter((e) => !e.a && !e.answeredAt && !e.dismissedAt);
  const harnessAsks = () => open().filter((e) => e.askedBy === 'harness');
  const route = () => hive.routeBossHold(ID, 'approval', { reason: REASON });
  const inbox = (who) => [...read(inboxDir(who)), ...read(path.join(inboxDir(who), '.done'))];
  const patch = (p) => { let why = ''; assert.ok(hive.patchTask(ID, p, { refused: (w) => { why = w; } }), `patch applied ${why}`); };
  const restart = () => { const next = new HiveManager(() => home); next.stopRouter?.(); return api(next, home); };
  const sweep = () => hive.sweepBossHolds();
  const ask = (q, approveAction) => {
    const text = approveAction ? `${q}\n\n${approveReplyLine(approveAction)}` : q;
    const p = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: hive.reviewLedger(), now: NOW, body: { id: ID, humanQAAppend: { q: text, ...(approveAction ? {} : { answers: ['Yes', 'No'] }) }, ...(approveAction ? { approveAction } : {}) } });
    assert.ok(p.ok, p.reason);
    patch(p.patch);
  };
  const answer = (a) => patch({ humanQA: (card().humanQA ?? []).map((e) => (!e.a && !e.dismissedAt ? { ...e, a, answeredAt: NOW } : e)) });
  return { hive, home, card, mails, inbox, fileInbox, open, harnessAsks, route, patch, restart, sweep, ask, answer };
}

const action = (head = HEAD) => ({ type: 'merge', repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head });
const text = (m) => `${m.subject}\n${m.body}`;

/** A held card is released to the pool, which refuses a new passed review: its worker takes it back first. */
const takeBack = (f) => f.patch({ assignee: 'bulbasaur', assignment: 'manual', releasedBy: undefined });

/** One hand-off so far: one Boss mail, no Lime ask, a hold that waits on the Boss. */
function handedOnce(f) {
  assert.equal(f.mails().length, 1, 'one Boss mail');
  assert.equal(f.harnessAsks().length, 0, 'no Camp-written ask');
  assert.equal(f.card().bossTriage?.waitingOn, 'boss');
  assert.ok(f.card().approvalHandoff?.source, 'the hold is recorded');
}

test('hands an approval hold to the Boss as one mail and no Lime ask', async (t) => {
  const f = await floor(t, { tokens: TOKENS });
  f.route();
  handedOnce(f);
  const m = f.mails()[0];
  for (const part of [ID, 'Trim the wake prompt', 'feat', '/r/w', HEAD, 'main', 'ask_lime', 'on_approve', 'one extra wake per ask +120']) assert.ok(text(m).includes(part), `mail names ${part}`);
  const h = f.card().approvalHandoff;
  assert.equal(h.to, 'god');
  assert.ok(h.key);
  assert.equal(classifyBossMail({ bossKind: 'approval-hold', from: 'harness', act: 'inform' }), 'decider');
});

test('does not mail twice for the same head and cost across a restart', async (t) => {
  const f = await floor(t);
  f.route();
  f.fileInbox();
  const g = f.restart();
  g.sweep();
  g.route();
  handedOnce(g);
});

test('sweep hands a held card off again once when its head changes', async (t) => {
  const f = await floor(t);
  f.route();
  f.patch({ reviewPassed: passed(HEAD2) });
  f.sweep();
  f.sweep();
  assert.equal(f.mails().length, 2);
  assert.ok(f.mails().some((m) => text(m).includes(HEAD2)));
  assert.equal(f.harnessAsks().length, 0);
});

test('a changed token cost after the mail hands the card off once more', async (t) => {
  const f = await floor(t, { tokens: TOKENS });
  f.route();
  f.patch({ tokens: GROWN });
  assert.equal(f.mails().length, 2);
  f.sweep();
  assert.equal(f.mails().length, 2);
});

function documentFloor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-handoff-doc-'));
  t.after(() => rmTree(dir));
  const doc = path.join(dir, 'design.md');
  fs.writeFileSync(doc, '# Design\n\n## Open questions\n- Which tray wins?\n');
  return floor(t, { reviewPassed: undefined, brief: `Design written to ${doc}` }).then((f) => ({ ...f, doc }));
}

test('a card with no branch mails a document hold with path and open questions', async (t) => {
  const f = await documentFloor(t);
  f.route();
  handedOnce(f);
  const body = text(f.mails()[0]);
  assert.ok(body.includes(f.doc));
  assert.ok(body.includes('Which tray wins?'));
  assert.match(body, /document/i);
  assert.doesNotMatch(body, /merge/i);
  assert.equal(f.card().approveAction, undefined);
});

test('an edited document is handed off again and an unchanged one is not', async (t) => {
  const f = await documentFloor(t);
  f.route();
  f.sweep();
  assert.equal(f.mails().length, 1);
  fs.appendFileSync(f.doc, '- And who owns it?\n');
  f.sweep();
  assert.equal(f.mails().length, 2);
});

// Each clearing path leaves {cycle} only: no source, so no hold and nothing for the sweep to mail.
const CLEARS = {
  bossSendBack: { sendBackHistory: [{ when: NOW, by: 'god', note: 'redo' }] },
  limeSendBack: { sendBackHistory: [{ when: NOW, by: 'human', note: 'redo' }] },
  reassign: { assignee: 'ivysaur' },
  backlog: { backloggedAt: NOW },
  done: { status: 'done' }
};

async function cleared(t, change) {
  const f = await floor(t);
  f.route();
  f.fileInbox();
  const before = f.card().approvalHandoff?.cycle ?? 0;
  f.patch(change);
  const h = f.card().approvalHandoff;
  assert.ok(h, 'the record stays');
  assert.equal(h.cycle, before + 1);
  assert.equal(h.source, undefined);
  assert.equal(h.key, undefined);
  assert.equal(h.to, undefined);
  return f;
}

test('a Boss send-back clears the hand-off and the next done mails again', async (t) => {
  const f = await cleared(t, CLEARS.bossSendBack);
  takeBack(f);
  f.patch({ reviewPassed: passed(HEAD2) });
  f.route();
  assert.equal(f.mails().length, 2);
});

test('a Lime send-back clears the hand-off record', async (t) => { await cleared(t, CLEARS.limeSendBack); });

test('reassigning the card clears the hand-off record', async (t) => { await cleared(t, CLEARS.reassign); });

test('backlogging the card clears the hand-off record', async (t) => { await cleared(t, CLEARS.backlog); });

test('a done card clears the hand-off record', async (t) => { await cleared(t, CLEARS.done); });

test('the sweep skips a cleared record after a send-back, reassign or backlog', async (t) => {
  for (const name of ['bossSendBack', 'reassign', 'backlog']) {
    const f = await cleared(t, CLEARS[name]);
    assert.equal(f.card().bossTriage, undefined, `${name}: the approval hold goes too`);
    f.restart().sweep();
    assert.equal(f.mails().length, 1, `${name}: no new mail`);
    assert.equal(f.card().bossTriage, undefined, `${name}: no hold restored`);
  }
});

test('a send-back then a done at the same head and cost mails the Boss again', async (t) => {
  const f = await cleared(t, CLEARS.bossSendBack);
  f.route();
  assert.equal(f.mails().length, 2);
});

test('a failed Boss mail keeps the hold and the next sweep sends it', async (t) => {
  const f = await floor(t);
  f.hive.send = () => { throw new Error('disk full'); };
  try { f.route(); } catch { /* a throw is one way the send fails */ }
  assert.equal(f.mails().length, 0);
  assert.ok(f.card().approvalHandoff?.source);
  assert.equal(f.card().approvalHandoff.key, undefined);
  assert.ok(f.card().bossTriage);
  delete f.hive.send;
  f.sweep();
  handedOnce(f);
});

test('with no Boss seat the hold waits and is mailed when one is registered', async (t) => {
  const f = await floor(t, {}, { boss: false });
  f.route();
  assert.ok(f.card().approvalHandoff?.source);
  assert.equal(f.card().approvalHandoff.key, undefined);
  assert.equal(f.harnessAsks().length, 0);
  await f.hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: f.home, isGod: true });
  assert.equal(f.mails().length, 1);
});

test('a restart between the hold write and the send mails it once', async (t) => {
  const f = await floor(t);
  f.hive.send = () => { throw new Error('crash'); };
  try { f.route(); } catch { /* the simulated crash */ }
  const g = f.restart();
  g.sweep();
  g.sweep();
  handedOnce(g);
});

test('a restart after delivery records the mail without sending it again', async (t) => {
  const f = await floor(t);
  f.route();
  handedOnce(f);
  f.fileInbox();
  const { key, to, ...unrecorded } = f.card().approvalHandoff;
  f.hive.writeTasks([{ ...f.card(), approvalHandoff: unrecorded }]);
  const g = f.restart();
  g.sweep();
  handedOnce(g);
  assert.equal(g.card().approvalHandoff.key, key);
  assert.equal(g.card().approvalHandoff.to, to);
});

test('a replaced Boss gets the pending hold once', async (t) => {
  const f = await floor(t);
  f.route();
  await f.hive.ensureAgent({ id: 'god2', name: 'Boss Two', provider: 'claude', cwd: f.home, isGod: true });
  f.sweep();
  f.sweep();
  assert.equal(f.mails('god2').length, 1);
  assert.equal(f.mails('god').length, 1);
});

test('no second mail while the Boss approval ask is open across a restart', async (t) => {
  const f = await floor(t);
  f.route();
  f.ask('**Merge the trim?**', action());
  const g = f.restart();
  g.sweep();
  g.route();
  assert.equal(g.mails().length, 1);
  assert.equal(g.open().length, 1);
});

test('a Boss ask for the current head and cost stands in for the mail', async (t) => {
  const f = await floor(t, { tokens: TOKENS });
  f.ask('**Merge the trim?**', action());
  f.route();
  assert.equal(f.mails().length, 0);
  assert.ok(f.card().approvalHandoff?.key);
  assert.equal(f.card().approvalHandoff.to, 'god');
});

/** One mail for the new key that names the open ask; the ask itself is untouched. */
function mailedPastAsk(f, count, names) {
  assert.equal(f.mails().length, count);
  assert.ok(f.mails().some((m) => text(m).includes('Merge the trim?') && (!names || text(m).includes(names))), 'names the open ask');
  assert.equal(f.open().length, 1);
  assert.equal(f.harnessAsks().length, 0);
}

test('a Boss ask for an older head does not stop the mail for the new head', async (t) => {
  const f = await floor(t);
  f.ask('**Merge the trim?**', action());
  f.patch({ reviewPassed: passed(HEAD2) });
  f.route();
  f.route();
  mailedPastAsk(f, 1, HEAD);
  assert.ok(text(f.mails()[0]).includes(HEAD2));
});

/** The same hold, reached through a review wait instead of a finished done. */
const wait = (f) => f.hive.routeReviewWait(ID, { cause: 'net-higher-hold', reason: 'net-higher tokens' });

test('a review wait mails the new head past a Boss ask for an older one', async (t) => {
  const f = await floor(t);
  f.ask('**Merge the trim?**', action());
  f.patch({ reviewPassed: passed(HEAD2) });
  assert.equal(f.card().review, undefined);
  assert.equal(wait(f), 'boss');
  wait(f);
  mailedPastAsk(f, 1, HEAD);
  assert.ok(text(f.mails()[0]).includes(HEAD2));
  assert.equal(f.card().approvalHandoff?.source?.head, HEAD2);
});

test('a review wait mails the new cost past a Boss ask at an older one', async (t) => {
  const f = await floor(t, { tokens: TOKENS });
  f.ask('**Merge the trim?**', action());
  f.patch({ tokens: GROWN });
  wait(f);
  wait(f);
  mailedPastAsk(f, 1);
});

test('a review wait past a Boss ask that is still current keeps the held done and mails nothing', async (t) => {
  const done = { from: 'bulbasaur', subject: 'trim done', body: 'trimmed' };
  const f = await floor(t, { tokens: TOKENS });
  f.ask('**Merge the trim?**', action());
  f.patch({ review: { requestedAt: NOW, done } });
  wait(f);
  assert.equal(f.mails().length, 0);
  assert.equal(f.open().length, 1);
  assert.deepEqual(f.card().review?.done, done);
});

test('a head that moves while a review wait rests on the Boss ask is mailed by the sweep', async (t) => {
  const done = { from: 'bulbasaur', subject: 'trim done', body: 'trimmed' };
  const f = await floor(t, { review: { requestedAt: NOW, done } });
  f.ask('**Merge the trim?**', action());
  assert.equal(wait(f), 'lime');
  f.sweep();
  assert.equal(f.mails().length, 0);
  assert.deepEqual(f.card().review?.done, done, 'the sweep keeps the held done');
  f.patch({ reviewPassed: passed(HEAD2) });
  f.sweep();
  f.sweep();
  mailedPastAsk(f, 1, HEAD);
  assert.ok(text(f.mails()[0]).includes(HEAD2));
});

test('a changed cost while the Boss ask is open mails once', async (t) => {
  const f = await floor(t, { tokens: TOKENS });
  f.ask('**Merge the trim?**', action());
  f.route();
  f.patch({ tokens: GROWN });
  f.sweep();
  f.sweep();
  mailedPastAsk(f, 1);
});

test('a changed head under an open yes or no ask mails once', async (t) => {
  const f = await floor(t);
  f.route();
  f.ask('**Merge the trim?**');
  f.sweep();
  assert.equal(f.mails().length, 1, 'the ask covers the mailed key');
  takeBack(f);
  f.patch({ reviewPassed: passed(HEAD2) });
  f.sweep();
  f.sweep();
  mailedPastAsk(f, 2);
});

test('after Lime declines the same head is held for the Boss without a new mail', async (t) => {
  const f = await floor(t);
  f.route();
  f.ask('**Merge the trim?**', action());
  f.answer('no');
  f.route();
  assert.equal(f.mails().length, 1);
  assert.equal(f.card().bossTriage?.waitingOn, 'boss');
  assert.equal(f.harnessAsks().length, 0);
});

test('a declined worker ask that stood in for the mail still mails the Boss', async (t) => {
  const f = await floor(t);
  const q = '**Merge the trim?**';
  f.patch({ humanQA: [{ q, askedAt: NOW, askedBy: 'bulbasaur' }], approveAction: { ...action(), q, askedAt: NOW, tokensAtAsk: null } });
  f.route();
  assert.equal(f.mails().length, 0);
  f.answer('no');
  f.route();
  assert.equal(f.mails().length, 1);
});

test('a failed approved merge mails the Boss once and writes no reviewer ask', async (t) => {
  const f = await floor(t, { review: { requestedAt: NOW }, approveAction: { ...action(), q: 'Merge?', askedAt: NOW }, humanQA: [{ q: 'Merge?', askedAt: NOW, askedBy: 'god', a: 'good', answeredAt: NOW }] });
  const fail = () => f.hive.routeReviewWait(ID, { cause: 'approved-merge-failed', reason: 'the approved merge did not land' });
  fail();
  f.patch({ review: { requestedAt: NOW } });
  fail();
  assert.equal(f.mails().length, 1);
  assert.equal(f.harnessAsks().length, 0);
});

test('every toLime cause mails the Boss, sets bossTriage and writes no ask', async (t) => {
  for (const cause of ['approved-merge-failed', 'infra-hold-cap', 'net-higher-hold', 'ambiguous-approve', 'no-reviewer']) {
    const f = await floor(t, { tokens: TOKENS, review: { requestedAt: NOW } });
    f.hive.routeReviewWait(ID, { cause, reason: `fixture ${cause}` });
    assert.equal(f.mails().length, 1, cause);
    assert.equal(f.harnessAsks().length, 0, cause);
    assert.ok(f.card().bossTriage, cause);
    assert.equal(f.card().review, undefined, cause);
  }
});

test('an answered unrelated question then hands the approval to the Boss', async (t) => {
  const f = await floor(t, { review: { requestedAt: NOW }, humanQA: [{ q: 'Which colour?', askedAt: NOW, askedBy: 'god' }] });
  f.hive.routeReviewWait(ID, { cause: 'net-higher-hold', reason: 'net-higher tokens' });
  assert.equal(f.mails().length, 0);
  assert.equal(f.card().review?.by, 'lime');
  f.answer('blue');
  f.hive.revalidateReviewWait(ID, 'lime-answered');
  assert.equal(f.mails().length, 1);
  assert.equal(f.harnessAsks().length, 0);
});

// An open question owes Lime an answer, not an approval: each of these routes a stuck card while one is open.
const question = { q: 'Which colour?', askedAt: NOW, askedBy: 'god' };
const stuckUnderQuestion = async (t, extra) => {
  const f = await floor(t, { review: { requestedAt: NOW }, humanQA: [question], ...extra });
  f.hive.routeReviewWait(ID, { cause: 'infra-hold-cap', reason: 'the suite timed out' });
  assert.equal(f.mails().length + heldWork(f).length, 0, 'the question is answered first');
  assert.equal(f.card().review?.by, 'lime');
  return f;
};
const answerQuestion = (f) => {
  f.answer('blue');
  f.hive.revalidateReviewWait(ID, 'lime-answered');
  assert.equal(f.harnessAsks().length, 0);
};

test('an open unrelated question does not turn stuck work into an approval hold', async (t) => {
  const f = await stuckUnderQuestion(t, { approvalRequired: false, reviewPassed: undefined, branch: 'feat' });
  assert.equal(f.card().approvalHandoff, undefined, 'no approval hold is stored');
  answerQuestion(f);
  assert.equal(heldWork(f).length, 1);
  assert.equal(f.card().approvalHandoff?.source, undefined);
  assert.equal(f.mails().length, 0);
});

test('stuck work that needs a yes is still handed off as an approval once the question is answered', async (t) => {
  const f = await stuckUnderQuestion(t, {});
  assert.equal(f.card().approvalHandoff?.deferred, true);
  answerQuestion(f);
  assert.equal(f.mails().length, 1);
  assert.equal(heldWork(f).length, 0);
});

test('an unapproved visual answer is still owed beside an open unrelated question', async (t) => {
  const visual = { q: '![still](/r/still.png) Good?', askedAt: NOW, askedBy: 'god', a: 'no', answeredAt: NOW };
  const f = await stuckUnderQuestion(t, { approvalRequired: false, humanQA: [visual, question] });
  assert.equal(f.card().approvalHandoff?.deferred, true, 'held as an approval, never as work that needs nothing from Lime');
});

test('a missing visual verdict returns the card to its worker with no Boss mail', async (t) => {
  const f = await floor(t, { kind: 'visual-judgment' });
  f.route();
  assert.equal(f.card().status, 'todo');
  assert.equal(f.mails().length, 0);
  assert.equal(f.card().approvalHandoff?.source, undefined);
});

test('a missing or unreadable review image returns the card with no Boss mail', async (t) => {
  const f = await floor(t, { bugFix: true });
  f.route();
  assert.equal(f.card().status, 'todo');
  assert.equal(f.mails().length, 0);
  assert.equal(f.card().approvalHandoff?.source, undefined);
});

// Asks as Camp wrote them before this change.
const MERGE_Q = '**Grookey trims the wake prompt: approve the merge?**\n\nReply **good** to merge feat into main.';
const REVIEW_Q = '**Grookey trims the wake prompt: send it to a reviewer?**\n\nWhy it needs you: the approved merge did not land.';
const harnessAsk = (q) => ({ q, askedAt: NOW, askedBy: 'harness', answers: ['good', 'no'] });
const OLD = { humanQA: [harnessAsk(MERGE_Q)], approveAction: { ...action(), q: MERGE_Q, askedAt: NOW } };
const answered = { q: 'Earlier?', askedAt: NOW, askedBy: 'harness', a: 'no', answeredAt: NOW };

test('open harness merge and reviewer asks are handed to the Boss once', async (t) => {
  for (const q of [MERGE_Q, REVIEW_Q]) {
    const f = await floor(t, { humanQA: [answered, harnessAsk(q)], approveAction: { ...action(), q, askedAt: NOW } });
    f.hive.recheckOpenMergeAsks();
    f.hive.recheckOpenMergeAsks();
    f.sweep();
    handedOnce(f);
    assert.equal(f.card().approveAction, undefined);
    assert.equal(f.card().humanQA.find((e) => e.q === 'Earlier?').a, 'no', 'an answered ask stays as it was');
  }
});

test('an old ask stays open when its hold cannot be written', async (t) => {
  const f = await floor(t, OLD);
  const patchTask = f.hive.patchTask.bind(f.hive);
  f.hive.patchTask = (id, p, o) => (p.approvalHandoff ? false : patchTask(id, p, o));
  f.hive.recheckOpenMergeAsks();
  assert.equal(f.harnessAsks().length, 1);
  assert.equal(f.mails().length, 0);
  delete f.hive.patchTask;
  f.hive.recheckOpenMergeAsks();
  handedOnce(f);
});

test('a retired old ask whose mail failed is mailed later with its branch', async (t) => {
  const f = await floor(t, { ...OLD, reviewPassed: undefined });
  f.hive.send = () => { throw new Error('disk full'); };
  try { f.hive.recheckOpenMergeAsks(); } catch { /* a throw is one way the send fails */ }
  assert.equal(f.harnessAsks().length, 0);
  delete f.hive.send;
  f.sweep();
  assert.equal(f.mails().length, 1);
  for (const part of ['feat', HEAD]) assert.ok(text(f.mails()[0]).includes(part));
});

test('an old ask the posting rules refuse is withdrawn and not handed to the Boss', async (t) => {
  const f = await floor(t, { ...OLD, bugFix: true });
  f.hive.recheckOpenMergeAsks();
  assert.equal(f.harnessAsks().length, 0);
  assert.equal(f.card().status, 'todo');
  assert.equal(f.mails().length, 0);
});

test('a net higher patch mails nothing and its done mails one hold with the cost', async (t) => {
  const f = await floor(t, { approvalRequired: false, reviewPassed: undefined });
  const outbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox', 'w-patch.json');
  fs.writeFileSync(outbox, JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: ID, tokens: TOKENS } }));
  f.hive.routeOnce();
  assert.equal(f.card().approvalRequired, true);
  assert.equal(f.hive.inbox('god').filter((m) => /net: higher/i.test(text(m))).length, 0);
  f.patch({ reviewPassed: passed() });
  f.route();
  handedOnce(f);
  assert.ok(text(f.mails()[0]).includes('one extra wake per ask +120'));
  assert.equal(f.hive.mailNetHigherHold, undefined);
});

test('a mailed hold is listed in one post-compact list only', async (t) => {
  const f = await floor(t);
  f.route();
  assert.ok(f.hive.bossCompactLine().includes(ID));
  assert.ok(!f.hive.bossCompactLine().includes(ID), 'a mailed hold is listed once');
  f.patch({ reviewPassed: passed(HEAD2) });
  f.sweep();
  assert.ok(f.hive.bossCompactLine().includes(ID), 'a hold mailed again at a new key is listed again');
});

test('a medium merge ask ranks below a plain high ask', () => {
  const ask = { q: 'ok?', askedAt: NOW };
  const DAYS_OUT = 30;
  const deadline = new Date(Date.parse(NOW) + DAYS_OUT * 24 * 60 * 60 * 1000).toISOString();
  const cards = [
    { id: 'medium', status: 'blocked', priority: 'medium', deadline },
    { id: 'merge', status: 'blocked', priority: 'medium', deadline, approveAction: ask },
    { id: 'high', status: 'blocked', priority: 'high' }
  ];
  assert.deepEqual(sortAsksByPriority(cards, cards, Date.parse(NOW), () => ask).map((c) => c.id), ['high', 'merge', 'medium']);
});

test('the Camp-written approval ask builder is deleted, not hidden behind a setting', () => {
  const routing = loadTs('src/main/bossHoldRouting.ts');
  for (const name of ['approvalAskBody', 'approvalWorkerLine']) assert.equal(routing[name], undefined, name);
});

test('measured prompt growth on an already held card mails the new head once', async (t) => {
  const { repo, wt, head } = renderableRepo(t, toolDescriptionGrows);
  const stale = { source: { ...passed(), repo, worktree: wt, branch: 'worker/camp-1', target: 'lime/local' }, assignee: 'bulbasaur', key: 'stale', to: 'god', cycle: 0 };
  const f = await floor(t, { branch: 'worker/camp-1', reviewPassed: undefined, approvalHandoff: stale, bossTriage: { at: NOW, reason: REASON, waitingOn: 'boss' }, status: 'blocked', testsReady: { branch: 'worker/camp-1', worktree: wt, head }, tokens: { ...TOKENS, net: 'lower' } });
  f.hive.setFfMergeDeps({ repos: { GT: repo, HoHo: repo, Camp: repo } });
  fs.writeFileSync(path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox', 'done.json'), JSON.stringify({ act: 'done', to: 'boss', subject: `${ID} done`, body: `${ID} done. Branch worker/camp-1` }));
  const posted = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'outbox', 'done.json');
  // A done whose git reads are pending stays in the outbox; route until it is taken.
  await until(() => { f.hive.routeOnce(); return !fs.existsSync(posted); });
    assert.equal(f.mails().length, 1);
  assert.ok(text(f.mails()[0]).includes(head));
  assert.match(text(f.mails()[0]), /characters/);
  assert.equal(f.harnessAsks().length, 0);
});

test('a done held for measured growth is reviewed before the Boss hears of it, then mailed once with the growth', async (t) => {
  const { repo, wt, head } = renderableRepo(t, toolDescriptionGrows);
  const f = await floor(t, { branch: 'worker/camp-1', approvalRequired: false, reviewPassed: undefined, steps: [{ title: 'work', kind: 'code' }], testsReady: { branch: 'worker/camp-1', worktree: wt, head }, tokens: { ...TOKENS, net: 'lower' } });
  await f.hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.hive.setFfMergeDeps({ repos: { GT: repo, HoHo: repo, Camp: repo } });
  f.hive.setMergeReviewer({ reviewBranch: async () => ({ ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] }) });
  const post = async (who, msg) => {
    const file = path.join(f.home, 'hive', 'agents', who, 'outbox', 'm.json');
    fs.writeFileSync(file, JSON.stringify(msg));
    await until(() => { f.hive.routeOnce(); return !fs.existsSync(file); });
    await f.hive.routeSettled();
  };
  await post('bulbasaur', { act: 'done', to: 'boss', cardId: ID, subject: `${ID} done`, body: `${ID} done. Branch worker/camp-1` });
  const [rc] = f.hive.openReviewCardsOf(ID);
  assert.ok(rc, JSON.stringify(f.hive.logTail(12)));
  assert.equal(f.mails().length, 0, 'the review comes first');
  assert.equal(f.hive.inbox('god').filter((m) => m.act === 'done').length, 0, 'the done rides in the later mail');
  assert.ok(f.card().approvalHandoff?.deferred && f.card().approvalHandoff.measured > 0, 'the hold is stored with its growth');
  await post('sprig', { act: 'done', to: 'boss', cardId: rc.id, subject: 'review', body: 'typed review attached', review: { card: ID, head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'work done' }], leftovers: [], tokens: { ...TOKENS, net: 'lower' } } });
  assert.equal(f.mails().length, 1);
  for (const part of [head, 'characters', 'done. Branch worker/camp-1']) assert.ok(text(f.mails()[0]).includes(part), part);
});

for (const status of ['doing', 'todo']) {
  for (const [kind, make] of [['merge', (t) => floor(t)], ['document', documentFloor]]) {
    test(`a sweep leaves a handed-off ${kind} card its worker took back as ${status} alone`, async (t) => {
      const f = await make(t);
      f.route();
      f.patch({ status, assignee: 'bulbasaur', bossTriage: undefined });
      f.sweep();
      f.patch({ tokens: TOKENS });
      f.sweep();
      assert.equal(f.card().status, status);
      assert.equal(f.card().assignee, 'bulbasaur');
      assert.equal(f.card().bossTriage, undefined);
      assert.equal(f.mails().length, 1);
    });
  }
}

test('a done routed after the worker took the card back still leaves doing', async (t) => {
  const f = await floor(t);
  f.route();
  f.patch({ status: 'doing', assignee: 'bulbasaur', bossTriage: undefined });
  f.route();
  assert.equal(f.card().status, 'todo');
  assert.equal(f.card().bossTriage?.waitingOn, 'boss');
});

for (const status of ['doing', 'todo']) {
  test(`work taken back as ${status} stays with its worker after a park drops the assignee, until a new done`, async (t) => {
    const f = await floor(t);
    f.route();
    f.ask('**Which option?**');
    f.answer('Yes');
    f.patch({ status, assignee: 'bulbasaur', assignment: 'manual', releasedBy: undefined, bossTriage: undefined });
    f.hive.applyTaskMessage('bulbasaur', 'task-patch', { id: ID, waitingOn: { kind: 'restart', why: 'a new build' } });
    assert.equal(f.card().assignee, '', 'the park released it');
    const next = f.restart();
    next.sweep();
    next.patch({ tokens: TOKENS });
    next.hive.releaseWorkerWaits({ now: NOW, appStart: true });
    next.sweep();
    assert.equal(next.card().workerWait, undefined);
    assert.equal(next.card().bossTriage, undefined);
    assert.equal(handedOffWait(next.card()), false);
    assert.equal(next.mails().length, 1);
    next.route();
    assert.equal(next.card().bossTriage?.waitingOn, 'boss', 'a new done is held again');
    assert.equal(next.card().approvalHandoff.takenBack, undefined);
  });
}

const heldWork = (f) => {
  const dir = path.join(f.home, 'hive', 'agents', 'god', 'inbox');
  return [dir, path.join(dir, '.done')].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(d, n), 'utf8'))) : [])).filter((m) => m.bossKind === 'held-work');
};

test('each send-back starts a new held-work episode: one mail per episode, for the same cause and head', async (t) => {
  const f = await floor(t, { approvalRequired: false, reviewPassed: undefined, review: { requestedAt: NOW } });
  const stuck = () => f.hive.routeReviewWait(ID, { cause: 'infra-hold-cap', reason: 'the suite timed out' });
  const history = [];
  for (let episode = 1; episode <= 3; episode++) {
    stuck();
    stuck();
    assert.equal(heldWork(f).length, episode, `episode ${episode}`);
    f.fileInbox();
    history.push({ when: NOW, by: 'god', answer: 'redo' });
    f.patch({ sendBackHistory: [...history], review: undefined, bossTriage: undefined });
    takeBack(f);
    f.patch({ status: 'doing', review: { requestedAt: NOW } });
  }
});

test('a document named relative to the hive root or the author folder is mailed, and an edit mails it again', async (t) => {
  const f = await floor(t, { reviewPassed: undefined, brief: `Design in research/${ID}/design.md and notes/plan.md. Nothing in research/gone.md.` });
  const root = path.join(f.home, 'hive');
  const put = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const design = put(path.join(root, 'research', ID, 'design.md'), '# Design\n\n## Open questions\n- Which tray wins?\n');
  const plan = put(path.join(root, 'agents', 'bulbasaur', 'notes', 'plan.md'), '# Plan\n\n## Open questions\n- Who owns the tray?\n');
  f.route();
  handedOnce(f);
  const body = text(f.mails()[0]);
  for (const part of [design, plan, 'Which tray wins?', 'Who owns the tray?']) assert.ok(body.includes(part), `mail names ${part}`);
  assert.ok(!body.includes(path.join(root, 'research', 'gone.md')), 'a file that does not exist is not listed');
  f.sweep();
  assert.equal(f.mails().length, 1);
  fs.appendFileSync(plan, '- And when?\n');
  f.sweep();
  assert.equal(f.mails().length, 2);
});

test('a done sender is the author of a card that names none: its relative document is mailed, once', async (t) => {
  const f = await floor(t, { assignee: undefined, reviewPassed: undefined, brief: 'Design in notes/plan.md.' });
  const plan = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'notes', 'plan.md');
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  fs.writeFileSync(plan, '# Plan\n\n## Open questions\n- Who owns the tray?\n');
  f.hive.routingDone = { from: 'bulbasaur', act: 'done', cardId: ID, subject: 'plan written', body: 'see the plan' };
  f.route();
  f.hive.routingDone = null;
  handedOnce(f);
  assert.ok(text(f.mails()[0]).includes(plan), 'the mail names the document');
  // A later pass has no done in hand: it keeps the author, so the hand-off stays the same one.
  f.sweep();
  assert.equal(f.mails().length, 1);
});

test('a sweep with no done in hand names a document by the done held on the card', async (t) => {
  const done = { from: 'bulbasaur', subject: 'plan written', body: 'see the plan' };
  const f = await floor(t, { assignee: undefined, reviewPassed: undefined, brief: 'Design in notes/plan.md.', review: { requestedAt: NOW, done }, bossTriage: { at: NOW, reason: REASON } });
  const plan = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'notes', 'plan.md');
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  fs.writeFileSync(plan, '# Plan\n\n## Open questions\n- Who owns the tray?\n');
  f.sweep();
  handedOnce(f);
  assert.ok(text(f.mails()[0]).includes(plan), 'the mail names the document');
  f.sweep();
  assert.equal(f.mails().length, 1);
});

test('a hold lifted from a pool card stays lifted on the next sweep', async (t) => {
  const f = await floor(t, { assignment: 'pool' });
  f.route();
  f.fileInbox();
  f.patch({ bossTriage: undefined, notes: 'returned to the pool: redo this' });
  f.sweep();
  assert.equal(f.card().bossTriage, undefined);
  assert.equal(f.mails().length, 1);
});

test('a sweep does not give a newer handed-off head way to the older passed review', async (t) => {
  const f = await floor(t);
  f.hive.handApprovalToBoss(ID, { reason: REASON, source: passed(HEAD2) });
  f.fileInbox();
  f.sweep();
  assert.equal(f.mails().length, 1);
  assert.equal(f.card().approvalHandoff.source.head, HEAD2);
});

test('a review card with no reviewer left waits for one, keeps its done and asks Lime nothing', async (t) => {
  const f = await floor(t, { approvalRequired: false, reviewPassed: undefined, review: { requestedAt: NOW }, branch: 'feat' });
  await f.hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  assert.ok(f.hive.openReviewCard(ID, { repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head: HEAD, done: { from: 'bulbasaur', subject: 'done', body: 'x' } }));
  f.hive.reviewerId = () => null;
  f.hive.reviewerLive = () => false;
  f.hive.revalidateReviewWait(ID, 'reassigned');
  assert.equal(f.mails().length, 0, 'no approval hold');
  assert.equal(f.harnessAsks().length, 0);
  assert.equal(f.card().review?.stage, 'no-reviewer');
  assert.equal(f.card().review?.done?.body, 'x');
});

test('a refused auto-merge of work that needs a yes mails the approval hold, and no hand-merge line', async (t) => {
  const f = await floor(t, { review: { requestedAt: NOW } });
  f.hive.holdForBoss('bulbasaur', 'god', { branch: 'feat', head: HEAD, cardId: ID, target: 'main' }, 'AUTO-MERGE REFUSED', 'no typed branch');
  assert.equal(f.mails().length, 1);
  assert.match(f.mails()[0].body, /no typed branch/);
  assert.deepEqual(f.hive.inbox('god').filter((m) => /hand merge/.test(m.body)), []);
});

/** Every Boss mail, of any kind, that carries this text. */
const heard = (f, why) => f.inbox('god').filter((m) => text(m).includes(why));

test('a held merge always reaches the Boss with its reason, whatever already stands in for the approval mail', async (t) => {
  const WHY = 'adds wording the card did not ask for: «Tap to win»';
  const hold = (f) => f.hive.holdForBoss('bulbasaur', 'god', { branch: 'feat', head: HEAD, cardId: ID, target: 'main' }, 'wording the card did not ask for', WHY);
  const rows = [
    ['nothing asked yet', () => {}, 0],
    ['a Boss ask for this head', (f) => f.ask('**Merge the trim?**', action()), 1],
    ['a Boss ask for this head, already recorded', (f) => { f.ask('**Merge the trim?**', action()); f.route(); }, 1],
    ['a worker ask for this head', (f) => { f.ask('**Merge the trim?**', action()); f.patch({ humanQA: f.card().humanQA.map((e) => ({ ...e, askedBy: 'bulbasaur' })) }); }, 1],
    ['a Boss ask for an older head', (f) => f.ask('**Merge the trim?**', action(HEAD2)), 1],
    ['an unrelated open question', (f) => f.ask('**Blue or red?**'), 1],
    ['the approval mail already sent', (f) => f.route(), 0],
    ['the approval mail sent, its record lost in a crash', (f) => { f.route(); const { key, to, ...rest } = f.card().approvalHandoff; f.patch({ approvalHandoff: rest }); }, 0]
  ];
  for (const [name, before, asks] of rows) {
    const f = await floor(t, { tokens: TOKENS });
    before(f);
    hold(f);
    assert.equal(heard(f, WHY).length, 1, `${name}: the Boss hears the reason once`);
    assert.equal(f.harnessAsks().length, 0, `${name}: no Camp-written ask`);
    assert.equal(f.open().length, asks, `${name}: the open questions are untouched`);
    // A question already in front of Lime must not be asked twice.
    if (name.startsWith('a Boss ask for this head')) assert.doesNotMatch(heard(f, WHY)[0].body, /ask them before any merge/, name);
  }
});

const LOWER = { ...TOKENS, net: 'lower', adds: 'nothing' };
const LOWER2 = { ...LOWER, removes: 'two wakes per ask' };
const RELEASE = { approvalRequired: false, bossTriage: undefined };

test('a cost change on a hold the Boss released mails nothing, and a cost that needs a yes mails once', async (t) => {
  for (const release of [RELEASE, { approvalRequired: false }]) {
    const f = await floor(t, { assignment: 'pool', tokens: LOWER });
    f.route();
    f.fileInbox();
    f.patch(release);
    const triage = f.card().bossTriage;
    f.patch({ tokens: LOWER2 });
    f.sweep();
    assert.equal(f.mails().length, 1, 'no second approval mail');
    assert.deepEqual(f.card().bossTriage, triage, 'the release stands');
    f.patch({ tokens: TOKENS });
    assert.equal(f.mails().length, 2, 'a net-higher cost is a new hold');
    assert.equal(f.card().approvalRequired, true);
  }
});

test('a released hold that is held again at the same head and cost mails the Boss again', async (t) => {
  const f = await floor(t, { assignment: 'pool' });
  f.route();
  f.fileInbox();
  f.patch(RELEASE);
  f.patch({ approvalRequired: true });
  f.route();
  assert.equal(f.mails().length, 2);
  assert.equal(f.card().bossTriage?.waitingOn, 'boss');
});

/** A hold deferred behind a live review of the same card. */
async function deferredByReview(t, extra = {}) {
  const f = await floor(t, { status: 'todo', assignee: undefined, assignment: 'pool', ...extra });
  f.hive.reviewOpening = ID;
  f.hive.handApprovalToBoss(ID, { reason: REASON, source: action(), owed: true });
  f.hive.reviewOpening = undefined;
  assert.equal(f.card().approvalHandoff.deferred, true);
  return f;
}

for (const status of ['doing', 'todo']) {
  test(`a hold deferred on a ${status} card its worker still has survives, and is mailed when no review opens`, async (t) => {
    const f = await floor(t, { status });
    f.hive.reviewOpening = ID;
    assert.equal(f.hive.handApprovalToBoss(ID, { reason: REASON, source: action(), owed: true }), 'deferred');
    f.hive.reviewOpening = undefined;
    assert.equal(f.card().approvalHandoff.deferred, true, 'its own write keeps it');
    f.patch({ brief: 'b2' });
    assert.equal(f.card().approvalHandoff.deferred, true, 'so does a later write that takes nothing back');
    f.hive.rerouteBareReviews();
    assert.equal(f.mails().length, 1);
  });
}

test('a deferred hold the Boss released is not run again when its review ends', async (t) => {
  const f = await deferredByReview(t);
  f.patch({ approvalRequired: false });
  f.hive.rerouteBareReviews();
  assert.equal(f.mails().length, 0);
  assert.equal(f.card().bossTriage, undefined);
});

test('a deferred hold that never rested on approvalRequired is still mailed when its review ends', async (t) => {
  const f = await deferredByReview(t, { approvalRequired: false });
  f.hive.rerouteBareReviews();
  assert.equal(f.mails().length, 1);
});

test('a hold released while a question is open is held work once the question is answered', async (t) => {
  const f = await floor(t);
  f.ask('**Which option?**');
  f.route();
  assert.equal(f.card().approvalHandoff.deferred, true);
  f.patch({ approvalRequired: false });
  f.answer('The first');
  f.hive.revalidateReviewWait(ID, 'lime-answered');
  assert.equal(f.mails().length, 0, 'no approval mail');
  assert.equal(heldWork(f).length, 1);
});

for (const extra of [{}, { bugFix: true }]) {
  const name = extra.bugFix ? 'a bug-fix card with no image' : 'a card';
  test(`an old reviewer ask on ${name} that needs no yes becomes one held-work mail`, async (t) => {
    const done = { from: 'bulbasaur', subject: 'done', body: 'x' };
    const f = await floor(t, { ...extra, approvalRequired: undefined, status: 'todo', humanQA: [harnessAsk(REVIEW_Q)], review: { by: 'lime', requestedAt: NOW, asks: 1, done } });
    f.hive.recheckOpenMergeAsks();
    f.hive.recheckOpenMergeAsks();
    f.hive.rerouteBareReviews();
    f.sweep();
    assert.equal(f.harnessAsks().length, 0, 'the old ask is withdrawn');
    assert.equal(f.mails().length, 0, 'no approval mail');
    assert.equal(heldWork(f).length, 1);
    assert.match(heldWork(f)[0].body, /the approved merge did not land/);
    assert.equal(f.card().review?.done?.body, 'x', 'the held done stays');
    assert.equal(f.card().approvalHandoff?.source, undefined, 'no approval hold');
    assert.doesNotMatch(JSON.stringify(f.card().notes ?? ''), /review image/);
  });
}

test('an old reviewer ask withdrawn just before a crash is still held work, not an approval', async (t) => {
  const f = await floor(t, { approvalRequired: undefined, reviewPassed: undefined, branch: 'feat', status: 'todo', humanQA: [harnessAsk(REVIEW_Q)], review: { by: 'lime', requestedAt: NOW, asks: 1 } });
  f.hive.routeReviewWait = () => { throw new Error('crash'); };
  f.hive.recheckOpenMergeAsks();
  const next = f.restart();
  next.hive.rerouteBareReviews();
  assert.equal(next.mails().length, 0);
  assert.equal(heldWork(next).length, 1);
});

test('an old reviewer ask on a card a live reviewer has since taken is only withdrawn', async (t) => {
  const f = await floor(t, { approvalRequired: undefined, status: 'todo', humanQA: [harnessAsk(REVIEW_Q)], review: { requestedAt: NOW }, reviewPassed: undefined, branch: 'feat' });
  await f.hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.hive.reviewerLive = () => true;
  assert.ok(f.hive.openReviewCard(ID, { repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head: HEAD }));
  f.hive.recheckOpenMergeAsks();
  assert.equal(f.harnessAsks().length, 0);
  assert.equal(heldWork(f).length + f.mails().length, 0);
  assert.equal(f.card().review?.by, 'sprig');
});

// Send-back 13: whatever names the merge (every source), one with nothing the target lacks is dropped for the next.
const GIT = { work: 1, merged: 0, unknown: 128 };
const bare = { reviewPassed: undefined };
const SOURCES = {
  hint: { card: bare, source: passed() },
  reviewPassed: { card: {} },
  approveAction: { card: { ...bare, approveAction: action() } },
  recorded: { card: { ...bare, status: 'blocked', approvalHandoff: { source: action(), assignee: 'bulbasaur', cycle: 0, reason: REASON } } },
  cardBranch: { card: { ...bare, branch: 'feat' } }
};
// fallback: the named source is on the target, and the card's branch has moved on to work the target lacks.
const STATES = {
  work: { ancestor: { [HEAD]: GIT.work }, mails: HEAD },
  merged: { ancestor: { [HEAD]: GIT.merged }, mails: undefined },
  unknown: { ancestor: { [HEAD]: GIT.unknown }, mails: HEAD },
  fallback: { ancestor: { [HEAD]: GIT.merged, [HEAD2]: GIT.work }, mails: HEAD2, card: { branch: 'feat' }, tip: HEAD2 }
};

for (const [sourceName, row] of Object.entries(SOURCES)) {
  for (const [stateName, state] of Object.entries(STATES)) {
    if (sourceName === 'cardBranch' && stateName === 'fallback') continue;
    test(`merge source ${sourceName}, git ${stateName}: ${state.mails ? 'approval mail for the merge' : 'document mail'}`, async (t) => {
      const f = await floor(t, { ...row.card, ...state.card });
      f.hive.setFfMergeDeps({
        repos: { GT: '/r', HoHo: '/r', Camp: '/r' },
        git: (_repo, args) => {
          if (args[0] === 'merge-base') return { status: state.ancestor[args[2]] ?? GIT.unknown, stdout: '', stderr: '' };
          if (args[0] === 'rev-parse') return { status: 0, stdout: `${state.tip ?? HEAD}\n`, stderr: '' };
          return { status: 128, stdout: '', stderr: '' };
        }
      });
      assert.ok(f.hive.routeBossHold(ID, 'approval', { reason: REASON, source: row.source }));
      handedOnce(f);
      const recorded = f.card().approvalHandoff.source;
      const body = text(f.mails()[0]);
      if (!state.mails) {
        assert.equal(recorded.type, 'document');
        assert.match(body, /document/i);
        assert.ok(!body.includes(HEAD), 'the merged head is not offered');
        return;
      }
      assert.equal(recorded.type, 'merge');
      assert.equal(recorded.head, state.mails);
      assert.ok(body.includes(state.mails), 'the mail names the head');
    });
  }
}

// Send-back 14: a rerun of a stored hold keeps the head it was handed, until the card gains a newer pass or a newer ask.
const RERUNS = {
  'an ask older than the hand-off, no passed review': { card: { reviewPassed: undefined }, steps: (f, hand) => { f.ask('**Merge the trim?**', action()); hand(HEAD2); } },
  'an ask newer than the hand-off, no passed review': { card: { reviewPassed: undefined }, steps: (f, hand) => { hand(HEAD); f.ask('**Merge the trim?**', action(HEAD2)); } },
  'an ask newer than the hand-off and its passed review': { card: {}, steps: (f, hand) => { hand(HEAD); f.ask('**Merge the trim?**', action(HEAD2)); } },
  'an ask for a hand-off newer than the passed review': { card: {}, steps: (f, hand) => { hand(HEAD2); f.ask('**Merge the trim?**', action(HEAD2)); } }
};

for (const [name, row] of Object.entries(RERUNS)) {
  test(`a rerun keeps the newest head: ${name}`, async (t) => {
    const f = await floor(t, { tokens: TOKENS, ...row.card });
    row.steps(f, (head) => assert.ok(f.hive.routeBossHold(ID, 'approval', { reason: REASON, source: passed(head) })));
    assert.equal(f.mails().length, 1);
    f.sweep();
    f.sweep();
    assert.equal(f.card().approvalHandoff.source.head, HEAD2, 'after a sweep');
    assert.equal(f.mails().length, 1, 'a sweep mails nothing new');
    f.patch({ tokens: GROWN });
    f.sweep();
    assert.equal(f.card().approvalHandoff.source.head, HEAD2, 'after a cost change');
    assert.equal(f.mails().length, 2, 'the new cost mails once');
    assert.ok(f.mails().every((m) => text(m).includes(HEAD2) || !text(m).includes('+900')), 'the new mail names the newest head');
  });
}

// Send-back 15: an owed yes on an art card with no unmerged branch is handed over as a document, never left with Lime.
const git = (dir, args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' } });

/** A splat card with a review image. landed: its open Camp ask names a head already on the target, with a visual PASS. */
async function artFloor(t, { landed }, extra = {}) {
  const f = await floor(t, { ...bare, kind: 'splat' });
  const img = path.join(f.home, 'hive', 'research', ID, 'review.png');
  fs.mkdirSync(path.dirname(img), { recursive: true });
  fs.writeFileSync(img, 'png');
  f.patch({ brief: `![review](${img})`, ...extra });
  if (!landed) return { ...f, bound: undefined };
  const repo = path.join(f.home, 'repo');
  fs.mkdirSync(repo);
  for (const args of [['init', '-b', 'main'], ['commit', '--allow-empty', '-m', 'work'], ['branch', 'feat']]) assert.equal(git(repo, args).status, 0);
  const head = git(repo, ['rev-parse', 'feat']).stdout.trim();
  f.hive.setFfMergeDeps({ repos: { Camp: repo }, git: (dir, args) => git(dir, args) });
  const imageSha256 = createHash('sha256').update(fs.readFileSync(img)).digest('hex');
  f.patch({ visualVerdict: { verdict: 'PASS', by: 'snivy', head, imagePath: img, imageSha256, at: NOW, question: 'ok?', depicts: 'none: flame effect' } });
  return { ...f, bound: { type: 'merge', repo, worktree: repo, branch: 'feat', target: 'main', head } };
}
const oldAsk = (f) => f.patch({ humanQA: [harnessAsk(MERGE_Q)], ...(f.bound ? { approveAction: { ...f.bound, q: MERGE_Q, askedAt: NOW } } : {}) });
const handedAsDocument = (f) => {
  handedOnce(f);
  assert.equal(f.card().approvalHandoff.source.type, 'document');
  assert.equal(f.card().approveAction, undefined);
};

for (const [name, shape] of Object.entries({ 'its head already on the target': { landed: true }, 'no branch': { landed: false } })) {
  test(`an old merge ask on an art card with ${name} is handed to the Boss once`, async (t) => {
    const f = await artFloor(t, shape);
    oldAsk(f);
    f.hive.recheckOpenMergeAsks();
    f.hive.recheckOpenMergeAsks();
    f.sweep();
    handedAsDocument(f);
  });

  test(`an old merge ask on an art card with ${name} is mailed later when its first mail failed`, async (t) => {
    const f = await artFloor(t, shape);
    oldAsk(f);
    f.hive.send = () => { throw new Error('disk full'); };
    f.hive.recheckOpenMergeAsks();
    assert.equal(f.mails().length, 0);
    delete f.hive.send;
    f.sweep();
    handedAsDocument(f);
  });
}

test('an owed yes on an art card with no branch waits for an open question, then goes to the Boss', async (t) => {
  const f = await artFloor(t, { landed: false }, { humanQA: [question] });
  f.hive.routeReviewWait(ID, { cause: 'net-higher-hold', reason: 'net-higher tokens' });
  assert.equal(f.card().approvalHandoff?.deferred, true);
  assert.equal(f.mails().length, 0);
  answerQuestion(f);
  handedAsDocument(f);
});

// Send-back 16: every cause that reaches toLime or holdAtBoss. `told` is what the real caller passes: it mails the Boss
// itself, so the router sends nothing. `answered`: Lime has already answered this card's merge ask.
const CAUSES = [
  { cause: 'approved-merge-failed', answered: true, told: true },
  { cause: 'ambiguous-approve', answered: true, told: true },
  { cause: 'infra-hold-cap', answered: true, told: true },
  { cause: 'approval-no-action', answered: true, told: true },
  { cause: 'lime-answered', answered: true },
  { cause: 'net-higher-hold' },
  { cause: 'no-reviewer' },
  { cause: 'auto-merge-refused', told: true },
  { cause: 'done-deferred' },
  { cause: 'done-auto-block' },
  { cause: 'lime-ask-lost' },
  { cause: 'legacy-review' },
  { cause: 'unrouted' }
];
const DONE = { from: 'bulbasaur', subject: 'done: trimmed', body: 'first report' };
const DONE2 = { ...DONE, body: 'second report' };
const harnessMail = (f) => {
  const dir = path.join(f.home, 'hive', 'agents', 'god', 'inbox');
  return [dir, path.join(dir, '.done')].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(d, n), 'utf8'))) : [])).filter((m) => m.from === 'harness');
};
function withBoss(f, label) {
  const c = f.card();
  assert.equal(c.bossTriage?.waitingOn, 'boss', `${label}: the Boss has the card`);
  assert.ok(!/back to you|back to the pool/.test(JSON.stringify(c.notes ?? '')), `${label}: it did not go back to its worker or the pool`);
  const inbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'inbox');
  assert.deepEqual(fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((n) => n.endsWith('.json')) : [], [], `${label}: its worker got no mail`);
  assert.notEqual(c.status, 'doing', `${label}: not left in doing`);
  assert.equal(f.harnessAsks().length, 0, `${label}: no Camp-written ask`);
}

const REVIEW_ROUTED = new Set(['approval-no-action', 'lime-answered', 'auto-merge-refused', 'done-deferred', 'done-auto-block', 'lime-ask-lost', 'legacy-review', 'unrouted']);

for (const row of CAUSES) for (const branch of [true, false]) for (const owes of [true, false]) {
  test(`table: ${row.cause}, ${row.answered ? 'answered' : 'unanswered'}, ${branch ? 'branch' : 'no branch'}, ${owes ? 'owes a yes' : 'owes none'}`, async (t) => {
    const humanQA = row.answered ? [{ q: 'Approve merging feat into main?', a: 'yes, but later', askedBy: 'god', askedAt: NOW, answeredAt: NOW }] : [];
    // An answered card is a bug fix with no image: the posting rules would refuse it if they ran.
    const f = await floor(t, { approvalRequired: owes, bugFix: !!row.answered, humanQA, reviewPassed: branch ? passed() : undefined, review: { requestedAt: NOW, done: DONE, doneAt: 1 } });
    const route = (g) => g.hive.routeReviewWait(ID, { cause: row.cause, reason: 'fixture', told: row.told, ...(branch ? { source: action() } : {}) });
    // A refused auto-merge asks the Boss for a hand merge, so it never stands in for the approval mail.
    const expected = row.told && !(row.cause === 'auto-merge-refused' && owes) ? 0 : 1;
    // Work no reviewer has accepted waits for one when none is live: the Boss hears that, and nobody writes Lime an ask.
    if (!branch && REVIEW_ROUTED.has(row.cause)) {
      route(f);
      assert.equal(f.card().review?.stage, 'no-reviewer');
      assert.equal(f.harnessAsks().length, 0);
      assert.deepEqual(harnessMail(f).map((m) => m.bossKind), ['review-unavailable']);
      return;
    }
    route(f);
    withBoss(f, 'first');
    assert.equal(harnessMail(f).length, expected, 'first');

    f.fileInbox();
    route(f);
    f.sweep();
    const g = f.restart();
    g.sweep();
    route(g);
    withBoss(g, 'swept again');
    assert.equal(harnessMail(g).length, expected, 'swept again');

    // The Boss handled the first without a send-back: the worker takes the card back and sends a new done at the same head.
    g.patch({ assignee: 'bulbasaur', assignment: 'manual', releasedBy: undefined, bossTriage: undefined });
    g.patch({ review: { requestedAt: NOW, done: DONE2, doneAt: 2 } });
    route(g);
    withBoss(g, 'second done');
    assert.equal(harnessMail(g).length, expected * 2, 'second done');
  });
}

test('the same done replayed with a later requestedAt mails once; the same words written again mail again', async (t) => {
  const f = await floor(t, { approvalRequired: false, reviewPassed: undefined, review: { requestedAt: NOW, done: DONE, doneAt: 1 } });
  const stuck = () => f.hive.routeReviewWait(ID, { cause: 'no-reviewer', reason: 'no reviewer seat' });
  stuck();
  f.fileInbox();
  f.patch({ review: { requestedAt: '2026-12-23T16:00:00.000Z', done: DONE, doneAt: 1 } });
  stuck();
  assert.equal(heldWork(f).length, 1);
  f.patch({ review: { requestedAt: NOW, done: DONE, doneAt: 2 } });
  stuck();
  assert.equal(heldWork(f).length, 2);
});

for (const cause of ['approved-merge-failed', 'ambiguous-approve', 'infra-hold-cap', 'approval-no-action']) {
  test(`${cause} held behind another question does not bounce for a missing image once it is answered`, async (t) => {
    const f = await floor(t, { bugFix: true });
    f.ask('Which tray wins?');
    f.hive.routeReviewWait(ID, { cause, reason: 'fixture', told: true, source: action() });
    f.answer('The left one');
    f.hive.revalidateReviewWait(ID, 'lime-answered');
    f.sweep();
    withBoss(f, cause);
  });
}

test('a hold deferred behind another question is mailed once when Lime answers that question with a yes and no reviewer is there', async (t) => {
  const f = await floor(t);
  assert.ok(!f.hive.reviewerId('PokeCamp'));
  const q = 'Is the short prompt fine?';
  f.patch({ humanQA: [{ q, askedAt: NOW, askedBy: 'bulbasaur', answers: 'yes_no' }] });
  f.route();
  assert.equal(f.card().approvalHandoff.deferred, true);
  assert.equal(f.mails().length, 0);
  f.answer('approved');
  f.hive.routeHumanAnswer(ID, q, 'approved');
  assert.equal(f.mails().length, 1);
  assert.ok(f.mails()[0].body.includes(HEAD), 'the mail names the head to approve');
  assert.equal(f.card().approvalHandoff.to, 'god');
  const again = f.restart();
  again.sweep();
  assert.equal(again.mails().length, 1);
});

// --- card 827: wording the card did not ask for is the Boss's to settle, never a Camp question to Lime ---
const WORDS = ['A thawing puzzle'];
const TEXT_DONE = { id: 'done-text', from: 'bulbasaur', subject: 'done: the wake prompt', body: 'Done.' };
const holdText = (f) => f.hive.holdPlayerText('bulbasaur', 'god', TEXT_DONE, { repo: '/r', branch: 'feat', target: 'main', head: HEAD, testLine: '', cardId: ID }, HEAD, { blocking: [], textAsk: WORDS });
const wordingMails = (f) => f.inbox('god').filter((m) => m.body.includes(WORDS[0]) && m.body.includes('playerTextAnswer'));
const bossAnswers = (f, playerTextAnswer, { sender = 'god', isBoss = true } = {}) => {
  const plan = planTaskMessage({ act: 'task-patch', sender, isBoss, tasks: f.hive.tasks().tasks, now: NOW, body: { id: ID, playerTextAnswer } });
  if (plan.ok) f.patch(plan.patch);
  return plan;
};
const redriven = (f) => {
  const calls = [];
  f.hive.runPreMergeReviewAndFinish = async (...a) => { calls.push(a); };
  return calls;
};
const sweepText = (f) => f.hive.sweepPlayerTextHolds(0);

for (const [name, extra] of [['a card that needs a yes', {}], ['a card that needs no yes', { approvalRequired: false }]]) {
  test(`unrequested wording on ${name}: one Boss mail, no question on the card`, async (t) => {
    const f = await floor(t, extra);
    assert.equal(holdText(f), true);
    assert.equal(holdText(f), true);
    assert.deepEqual(f.card().humanQA ?? [], []);
    assert.equal(wordingMails(f).length, 1);
    assert.deepEqual(f.card().playerTextHold.strings, WORDS);
  });
}

test('the Boss still hears about wording when an older deferred hold resends its own reason', async (t) => {
  const f = await floor(t);
  f.ask('Which tray wins?');
  f.route();
  f.answer('The left one');
  holdText(f);
  assert.ok(wordingMails(f).length >= 1, 'keep or cut reached the Boss');
});

test('the Boss keep re-drives the held done once and approves the wording', async (t) => {
  const f = await floor(t);
  holdText(f);
  const calls = redriven(f);
  assert.equal(bossAnswers(f, 'keep').ok, true);
  await sweepText(f);
  await sweepText(f);
  assert.equal(calls.length, 1);
  assert.deepEqual(f.card().playerTextApproved, WORDS);
  assert.equal(f.card().playerTextHold, undefined);
});

test('the Boss cut sends the card back once', async (t) => {
  const f = await floor(t);
  holdText(f);
  assert.equal(bossAnswers(f, 'cut').ok, true);
  await sweepText(f);
  await sweepText(f);
  assert.deepEqual(f.card().playerTextCut, WORDS);
  assert.equal(f.card().playerTextHold, undefined);
  assert.equal(f.card().status, 'todo');
  assert.equal(f.card().sendBacks, 1);
});

test('keep or cut is the Boss alone, on a held card, in those words', async (t) => {
  const f = await floor(t);
  assert.equal(bossAnswers(f, 'keep').ok, false, 'nothing is held');
  holdText(f);
  assert.equal(bossAnswers(f, 'keep', { sender: 'bulbasaur', isBoss: false }).ok, false);
  assert.equal(bossAnswers(f, 'maybe').ok, false);
});

test('an open wording question Camp wrote before is handed to the Boss once', async (t) => {
  const q = 'PLAYER TEXT: old question';
  const f = await floor(t, { humanQA: [{ q, askedAt: NOW }], playerTextHold: { strings: WORDS, head: HEAD, q, askedAt: NOW, owner: 'bulbasaur' } });
  await sweepText(f);
  await sweepText(f);
  assert.ok(f.card().humanQA[0].dismissedAt);
  assert.equal(f.card().playerTextHold.q, undefined);
  assert.equal(wordingMails(f).length, 1);
});

test('a re-asked hold that goes to the Boss reports the Boss, not Lime', async (t) => {
  const asked = await floor(t, { review: { by: 'lime', requestedAt: NOW, asks: 1 } });
  assert.equal(asked.hive.revalidateReviewWait(ID, 'reassigned'), 'boss');
  const q = withCost('Approve?', TOKENS);
  const cost = await floor(t, { tokens: GROWN, review: { by: 'lime', requestedAt: NOW, asks: 1 }, humanQA: [{ q, askedBy: 'harness', askedAt: NOW, a: 'Approve', answeredAt: '2026-12-23T16:00:00.000Z' }] });
  assert.equal(cost.hive.revalidateReviewWait(ID, 'reassigned'), 'boss');
  for (const f of [asked, cost]) {
    const row = logRows(f.hive).filter((e) => e.kind === 'review-wait-revalidated').pop();
    assert.equal(row.to, 'boss');
  }
});
