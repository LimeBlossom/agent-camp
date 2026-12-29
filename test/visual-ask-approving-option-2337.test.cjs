'use strict';

// Card task-20261208040601-2337: Lime picked option B on a visual ask, which voided Snivy's PASS and held the merge.
// A picked option now has the meaning the ask gave it (ask_lime approve_answers).

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logRows } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { needsLimeApproval, approvalHolds } = loadTs('src/main/harnessFfMerge.ts');
const { classifyAskAnswer } = loadTs('src/shared/askAnswerClass.ts');
const { infraRetryGate } = loadTs('src/main/hiveInfraHold.ts');
const { writeAskAnswer, applyAskAnswers, BOSS_RECORDED_VIA } = loadTs('src/main/askRelay.ts');

const NOW = '2026-12-21T20:00:00Z';
const HEAD = `021d344${'0'.repeat(33)}`;
const ID = 'task-2337';
const OPTIONS = ['A', 'B', 'C'];
const Q = '**Publish this page?**\n\n- A: publish\n- B: publish, separate rename card\n- C: do not publish\n\n![page](/shots/page.png)';
// Lime's answer to the 2337 ask, verbatim from tasks.json (2026-12-21).
const LIME_B = 'B.  For future reference, though, sonnet is not to be given writing tasks.';
const HEDGED = 'B, but fix the title first';
const ACTION = { type: 'merge', q: Q, repo: '/nonexistent/repo', worktree: '/nonexistent/repo', branch: 'wally/page', target: 'main', head: HEAD };

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
}

const ask = (extra = {}) => ({ q: Q, askedAt: NOW, askedBy: 'boss', answers: OPTIONS, ...extra });

const card = (extra = {}) => ({
  id: ID, title: 'Publish the page', status: 'blocked', kind: 'code', assignee: 'wally', project: 'WWR', branch: 'wally/page',
  dependsOn: [], createdAt: NOW,
  visualVerdict: { verdict: 'PASS', by: 'snivy', head: HEAD, imagePath: '/shots/page.png', imageSha256: 'ab'.repeat(32), at: NOW, question: 'Does it read?' },
  ...extra
});

/** The 2337 card on a floor, with `entry` answered `a` and routed as every intake does. */
function answered(t, entry, a, cardExtra = {}) {
  const home = tmp(t, 'md-2337-');
  const hiveDir = path.join(home, 'hive');
  const agents = {
    boss: { id: 'boss', name: 'Boss', role: 'orchestrator (boss)', isGod: true },
    wally: { id: 'wally', name: 'Wally', role: 'Software Developer' }
  };
  for (const id of Object.keys(agents)) {
    fs.mkdirSync(path.join(hiveDir, 'agents', id, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(hiveDir, 'agents', id, 'outbox'), { recursive: true });
  }
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({ godId: 'boss', agents }));
  fs.writeFileSync(path.join(hiveDir, 'tasks.json'), JSON.stringify({ tasks: [card({ ...cardExtra, humanQA: [{ ...entry, a, answeredAt: NOW }] })] }));
  const hive = new HiveManager(() => home);
  const merged = [];
  hive.mergeApprovedCard = (task) => { merged.push(task.id); return { assignee: null, boss: false }; };
  const routed = hive.routeHumanAnswer(ID, entry.q, a);
  hive.flushWritesSync();
  const rows = logRows(hive);
  return { home, hive, routed, merged, card: hive.tasks().tasks.find((x) => x.id === ID), voided: rows.filter((r) => r.kind === 'visual-verdict-voided') };
}

test('a bare approving label keeps the PASS and holds nothing', (t) => {
  const f = answered(t, ask({ approves: ['A', 'B'] }), 'B');
  assert.equal(f.card.visualVerdict?.head, HEAD);
  assert.deepEqual(f.voided, []);
  assert.equal(needsLimeApproval(f.card), false);
  assert.deepEqual(approvalHolds(f.card), []);
});

test('a non-approving option still voids the PASS and holds the merge', (t) => {
  for (const a of ['C', 'C. The title is wrong']) {
    const f = answered(t, ask({ approves: ['A', 'B'] }), a);
    assert.equal(f.card.visualVerdict, undefined, a);
    assert.equal(f.voided[0]?.cause, 'lime-non-approval', a);
    assert.equal(needsLimeApproval(f.card), true, a);
  }
});

test('a worker-asked pick of a non-approving label goes to the worker, however negative the label reads', (t) => {
  const q = '**Publish this page?** Publish or Don\'t publish.\n\n![page](/shots/page.png)';
  const entry = ask({ q, askedBy: 'wally', answers: ['Publish', "Don't publish"], approves: ['Publish'] });
  for (const a of ["Don't publish", 'Don\u2019t publish.']) {
    const f = answered(t, entry, a);
    assert.equal(f.routed.assignee, 'wally', a);
    assert.equal(f.hive.inbox('wally').length, 1, a);
    assert.equal(f.card.status, 'todo', a);
    assert.equal(f.voided[0]?.cause, 'lime-non-approval', a);
    assert.equal(needsLimeApproval(f.card), true, a);
  }
});

test('an ask stored without approves reads as before: B voids and holds, a bare good approves', (t) => {
  const f = answered(t, ask(), LIME_B);
  assert.equal(f.card.visualVerdict, undefined);
  assert.equal(needsLimeApproval(f.card), true);
  const good = answered(t, ask(), 'good');
  assert.equal(good.card.visualVerdict?.verdict, 'PASS');
  assert.equal(needsLimeApproval(good.card), false);
});

// Every send-back was free English after an approving label being read as harmless, so only the closed lists approve.
const AFTER_LABEL = [LIME_B, HEDGED,
  'B, for future reference, name the rename card', 'B. For future reference, you do not need to ask me about a rename card.',
  'B. For future reference, ask sooner, and fix the title', 'B, for future reference, ask sooner, and fix the title',
  'B. For future reference ask sooner and fix the title', 'B. Next time ask sooner, fix the title', 'B. In future ask sooner - reduce the glow',
  'B. For future reference, ask sooner (also center the logo)', 'B. For future reference, though, ask sooner & fix the title',
  'B. For future reference, ask sooner or reduce the glow', 'B. For future reference ask sooner or fix the title',
  'B. For future reference ask sooner or else reduce the glow', 'B. Next time ask sooner nor fix the title',
  'B. For future reference, ask sooner instead fix the title', 'B. For future reference, ask sooner otherwise reduce the glow',
  'B. For future reference, ask sooner before you fix the title', 'B. For future reference ask sooner fix the title',
  'B. For future reference, fix the title', 'B because it reads better reduce the glow', 'B because it reads better, reduce the glow',
  'B. Reduce the glow', 'B, darker', 'B next time', 'B once CI passes', "B, don't merge yet", 'B or C'];

test('an approving label alone, or with a known remark or reason, approves', () => {
  const entry = { answers: OPTIONS, approves: ['A', 'B'] };
  for (const a of ['B', 'B.', 'b.', 'b thanks', '**B**', 'B, thanks', 'B because it reads better', 'B as shown']) {
    assert.equal(classifyAskAnswer(entry, a), 'approve', a);
  }
  // A reply that opens with a label is an answer, never a question back, and a question after an approving one never approves.
  assert.equal(classifyAskAnswer(entry, 'B, is the title final?'), 'ambiguous');
  assert.equal(classifyAskAnswer(entry, 'B is the final title?'), 'question');
  for (const a of ['C', 'A darker one', 'B-roll', 'Both']) assert.notEqual(classifyAskAnswer(entry, a), 'approve', a);
});

test('any other words after an approving label go to the Boss: no merge, held, PASS kept', (t) => {
  for (const a of AFTER_LABEL) {
    for (const extra of [{}, { approveAction: ACTION }]) {
      const f = answered(t, ask({ approves: ['A', 'B'], askedBy: 'wally' }), a, extra);
      assert.equal(classifyAskAnswer(ask({ approves: ['A', 'B'] }), a), 'ambiguous', a);
      assert.deepEqual(f.merged, [], a);
      assert.equal(f.card.visualVerdict?.head, HEAD, a);
      assert.deepEqual(f.voided, [], a);
      assert.equal(needsLimeApproval(f.card), true, a);
      assert.equal(f.routed.boss, true, a);
      assert.equal(f.hive.inbox('wally').length, 0, a);
      assert.match(f.hive.inbox('boss').map((m) => m.body).join('\n'), /answer_ask recorded:true, or send the card back/, a);
    }
  }
});

/** The Boss records Lime's approval (answer_ask recorded:true) and main applies it. */
function record(f, word = 'good') {
  const root = path.join(f.home, 'hive');
  const written = writeAskAnswer(root, { cardId: ID, answer: word }, 'boss', new Date(), BOSS_RECORDED_VIA);
  assert.equal(written.ok, true, written.error);
  applyAskAnswers(root, {
    tasks: () => f.hive.tasks(),
    patchTask: (id, patch) => f.hive.patchTask(id, patch),
    routeAnswer: (id, q, a) => { f.hive.routeHumanAnswer(id, q, a); },
    reject: (_relay, why) => assert.fail(why)
  });
  f.hive.flushWritesSync();
  return f.hive.tasks().tasks.find((x) => x.id === ID);
}

test('the Boss recording the approval lifts the hold on a hedged pick, without an on_approve', (t) => {
  const f = answered(t, ask({ approves: ['A', 'B'] }), HEDGED);
  const after = record(f);
  assert.deepEqual(approvalHolds(after), []);
  assert.equal(needsLimeApproval(after), false);
  assert.equal(after.visualVerdict?.head, HEAD);
});

test('a recorded approval lands on the held visual ask, not on a later follow-up question', (t) => {
  const f = answered(t, ask({ approves: ['A', 'B'] }), HEDGED);
  const followUp = { q: 'Which title should the next page carry?', askedAt: NOW, askedBy: 'boss', a: 'The old one', answeredAt: NOW };
  assert.equal(f.hive.patchTask(ID, { humanQA: [...f.card.humanQA, followUp] }), true);
  assert.deepEqual(approvalHolds(record(f)), []);
});

test('a recorded approval changes nothing on an ask stored without approves', (t) => {
  const f = answered(t, ask(), HEDGED);
  assert.equal(needsLimeApproval(record(f)), true);
});

test('the longest label is the one picked, and a non-approving label never approves whatever it says', () => {
  const publish = { answers: ['Publish', 'Publish later'], approves: ['Publish'] };
  assert.equal(classifyAskAnswer(publish, 'Publish'), 'approve');
  assert.notEqual(classifyAskAnswer(publish, 'Publish later'), 'approve');
  assert.notEqual(classifyAskAnswer({ answers: ['Fine', 'Redo'], approves: ['Redo'] }, 'Fine'), 'approve');
  assert.notEqual(classifyAskAnswer({ answers: OPTIONS, approves: [] }, 'good'), 'approve');
  assert.equal(classifyAskAnswer({ answers: OPTIONS, approves: ['B'] }, 'good'), 'approve');
});

test('an ask with no option labels is no looser: only a bare approval approves', () => {
  for (const entry of [undefined, { answers: 'yes_no' }]) {
    assert.equal(classifyAskAnswer(entry, 'yes'), 'approve');
    assert.equal(classifyAskAnswer(entry, 'yes. For future reference, skip this'), 'ambiguous');
  }
});

test('an infra-held merge approved by a label keeps its approval on retry', () => {
  const action = { type: 'merge', q: Q, repo: '/nonexistent/repo', worktree: '/nonexistent/repo', branch: 'wally/page', target: 'main', head: HEAD };
  const held = card({ approveAction: action, humanQA: [ask({ approves: ['B'], a: 'B', answeredAt: NOW })] });
  const hive = { appendLog() {}, patchTask: () => true };
  assert.equal(infraRetryGate.call(hive, held, action)?.answer, 'B');
});

function asker(t, cardExtra, prefix = 'md-2337-ask-') {
  const root = tmp(t, prefix);
  const tasks = [card(cardExtra)];
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  const png = path.join(root, 'research', 'page.png');
  fs.mkdirSync(path.dirname(png), { recursive: true });
  fs.writeFileSync(png, 'png');
  const run = (o = {}) => askLime({
    hiveRoot: root, agentId: 'boss', cardId: ID, kind: 'decision', outboxDir: path.join(root, 'out'),
    questionMd: '**Publish this page?**\n\n- A: publish\n- B: publish, separate rename card\n- C: do not publish', answers: OPTIONS, images: [png], ...o
  });
  const plan = (body) => planTaskMessage({ act: 'task-patch', sender: 'boss', isBoss: true, tasks: [card({ ...cardExtra, status: 'doing' })], now: NOW, body });
  return { root, run, plan };
}

test('ask_lime counts the worker\'s own <worker>/<card id> branch when the card records none', (t) => {
  const a = asker(t, { branch: undefined, visualVerdict: undefined });
  const repo = tmp(t, 'md-2337-repo-');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'base');
  fs.writeFileSync(path.join(a.root, 'projects.json'), JSON.stringify([{ name: 'WWR', repo, base: 'main' }]));
  fs.writeFileSync(path.join(a.root, 'registry.json'), JSON.stringify({ godId: 'boss', agents: { wally: { id: 'wally', name: 'Wally' } } }));
  const before = a.run();
  assert.equal(before.ok, true, before.error);
  git('branch', `wally/${ID}`);
  const refused = a.run();
  assert.equal(refused.ok, false);
  assert.match(refused.error, /approve_answers is missing/);
  const stated = a.run({ approveAnswers: ['A', 'B'] });
  assert.equal(stated.ok, true, stated.error);
});

test('ask_lime refuses a visual option ask on a card with a merge until it says which labels approve', (t) => {
  const a = asker(t);
  const refused = a.run();
  assert.equal(refused.ok, false);
  assert.match(refused.error, /approve_answers is missing/);
  for (const approveAnswers of [['A', 'B'], []]) {
    const r = a.run({ approveAnswers });
    assert.equal(r.ok, true, r.error);
    const planned = a.plan(r.patchPayload.body);
    assert.equal(planned.ok, true, planned.reason);
    assert.deepEqual(planned.patch.humanQA.at(-1).approves, approveAnswers);
  }
  assert.equal(a.run({ approveAnswers: ['D'] }).ok, false);
});

test('a video under a hive path with a space is visual to ask_lime and to the card patch', (t) => {
  const a = asker(t, undefined, 'md 2337 spaced ');
  const clip = path.join(a.root, 'research', 'the clip.mp4');
  fs.writeFileSync(clip, 'mp4');
  const video = { images: undefined, videos: [clip] };
  const refused = a.run(video);
  assert.match(String(refused.error), /approve_answers is missing/);
  const r = a.run({ ...video, approveAnswers: ['B'] });
  assert.equal(r.ok, true, r.error);
  const planned = a.plan(r.patchPayload.body);
  assert.equal(planned.ok, true, planned.reason);
});

test('the refusal on an on_approve ask does not offer [], which that ask cannot send', (t) => {
  const onApprove = { type: 'merge', repo: '/nonexistent/repo', worktree: '/nonexistent/repo', branch: 'wally/page', target: 'main' };
  const refused = asker(t).run({ onApprove, resolveHeadFn: () => HEAD });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /approve_answers is missing/);
  assert.match(refused.error, /one or more of \["A","B","C"\]\.$/);
  assert.doesNotMatch(refused.error, /\[\]/);
});

test('ask_lime needs no approve_answers without a merge, without an image, or on yes_no', (t) => {
  const noMerge = asker(t, { branch: undefined, visualVerdict: undefined }).run();
  assert.equal(noMerge.ok, true, noMerge.error);
  const dropped = asker(t, { merge: false }).run();
  assert.equal(dropped.ok, true, dropped.error);
  const text = asker(t).run({ images: undefined });
  assert.equal(text.ok, true, text.error);
  const yesNo = asker(t).run({ answers: 'yes_no' });
  assert.equal(yesNo.ok, true, yesNo.error);
});
