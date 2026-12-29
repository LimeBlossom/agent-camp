'use strict';

// Card 2397 (folds 2334): the harness merges a done card after its merge review; the Boss only when the done is
// held or a merge fails. No worker- or Boss-facing text may say the Boss merges on that path, and the waiting
// state is read from the typed `review` field, never from the note phrase "awaiting boss merge".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const ROOT = path.join(__dirname, '..');
const mergeNote = loadTs('src/main/mergeNote.ts');
const { AUTO_BLOCK_NOTE, doneAutoBlockPatch } = loadTs('src/main/doneAutoBlock.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { declineMail } = loadTs('src/main/harnessFfMerge.ts');
const { todoNudgeText, TodoNudger } = loadTs('src/main/todoNudge.ts');
const { coreProtocolEssentials } = loadTs('src/main/contextPack.ts');
const { standupProblems } = loadTs('src/main/standupGate.ts');
const { cardResumeRefusal } = loadTs('src/main/unityBroker.ts');
const { blockedWork } = loadTs('src/main/handoff.ts');
const { isHeldByOtherReason } = loadTs('src/main/autoUnblockDependents.ts');
const { awaitingMergeNote } = loadTs('src/main/approvedMerge.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const OLD_PHRASE = /awaiting\s+boss\s+merge/i;
const BOSS_MERGES = /awaiting\s+boss\s+merge|ask the Boss to merge|for the Boss to merge|Boss('s)? (review or )?merge\b/i;
const REVIEW = { requestedAt: '2026-12-09T10:00:00.000Z' };

// ---- 1. Templates: nothing says the Boss merges on the harness-merge path ------------------------------------

/** Every string and template-literal piece in a source file (comments and regex literals excluded). */
function literalTexts(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true);
  const out = [];
  const visit = (n) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) { out.push(n.head.text); for (const s of n.templateSpans) out.push(s.literal.text); }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const sourceFiles = (dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true })
  .filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(dir, f));

test('no string in src says "awaiting boss merge" or tells a worker to ask the Boss to merge', () => {
  const hits = [];
  for (const file of [...sourceFiles('src/main'), ...sourceFiles('src/shared')]) {
    for (const s of literalTexts(file)) {
      if (OLD_PHRASE.test(s) || /ask the Boss to merge/i.test(s)) hits.push(`${file}: ${s.slice(0, 120)}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('one named constant holds the waiting note, and the auto-block note is it', () => {
  assert.equal(typeof mergeNote.MERGE_WAIT_NOTE, 'string');
  assert.ok(mergeNote.MERGE_WAIT_NOTE.trim().length > 0);
  assert.equal(AUTO_BLOCK_NOTE, mergeNote.MERGE_WAIT_NOTE);
  assert.doesNotMatch(mergeNote.MERGE_WAIT_NOTE, /boss/i, 'the harness merges this path, not the Boss');
  assert.match(mergeNote.MERGE_WAIT_NOTE, /harness/i, 'the note names who merges');
});

test('the worker core protocol and the todo nudge do not say the Boss merges', () => {
  assert.doesNotMatch(coreProtocolEssentials('claude-repl'), BOSS_MERGES);
  const text = todoNudgeText([{ id: 'c1', title: 'T', status: 'todo' }], '/out');
  assert.doesNotMatch(text, BOSS_MERGES);
});

test('a dirty or broken main tree tells the worker what happens next, not to ask the Boss', () => {
  for (const cause of ['dirty', 'merge', 'status']) {
    const m = declineMail({ cause, branch: 'w1/x', target: 'lime/local', reason: 'r', cardId: 'c1' });
    assert.doesNotMatch(m.body, /ask the Boss/i, cause);
    assert.match(m.body, /fresh done/i, `${cause}: the worker learns its next step`);
    assert.match(m.body, /harness/i, `${cause}: the worker learns the harness retries the merge`);
  }
});

test('the brief refusal on a done does not say the Boss merges', () => {
  const r = planTaskMessage({
    act: 'task-patch', body: { id: 'a', notesAppend: mergeNote.MERGE_WAIT_NOTE }, sender: 'w1', isBoss: false, now: 'x',
    tasks: [{ id: 'a', title: 'T', status: 'doing', assignee: 'w1', dependsOn: [] }], doneAutoBlock: true
  });
  assert.equal(r.ok, false, 'a done with no brief is refused');
  assert.doesNotMatch(r.reason, BOSS_MERGES);
});

test('Boss-facing notes for an answered in-review card do not say "awaiting boss merge"', () => {
  assert.doesNotMatch(awaitingMergeNote('w1', true), OLD_PHRASE);
  assert.doesNotMatch(awaitingMergeNote('w1', false), OLD_PHRASE);
});

// ---- 2. taskPatch: review comes from the typed done signal, never the note text ------------------------------

const card = (status, extra = {}) => ({ id: 'a', title: 'T', status, assignee: 'w1', dependsOn: [], ...extra });
const plan = (tasks, body, sender, isBoss, extra = {}) => planTaskMessage({ act: 'task-patch', body, sender, isBoss, tasks, now: 'x', ...extra });

test('a worker note saying "awaiting boss merge" sets no review', () => {
  const r = plan([card('doing', { startedAt: 'y', brief: 'b' })], { id: 'a', notesAppend: 'awaiting boss merge' }, 'w1', false);
  assert.equal(r.ok, true);
  assert.equal(r.patch.review, undefined);
});

test('a Boss note saying "awaiting boss merge" on a started card sets no review', () => {
  const r = plan([card('doing', { startedAt: 'y' })], { id: 'a', notesAppend: 'awaiting boss merge' }, 'god', true);
  assert.equal(r.ok, true);
  assert.equal(r.patch.review, undefined);
});

test('a worker note with the phrase and no brief is not refused for a brief (it is only a note)', () => {
  const r = plan([card('doing', { startedAt: 'y' })], { id: 'a', notesAppend: 'awaiting boss merge' }, 'w1', false);
  assert.equal(r.ok, true);
});

test('the typed done auto-block sets review with the waiting note', () => {
  const r = plan([card('doing', { startedAt: 'y', brief: 'b' })], { id: 'a', notesAppend: mergeNote.MERGE_WAIT_NOTE }, 'w1', false, { doneAutoBlock: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.patch.review, { by: 'camp-route', cause: 'done-auto-block', requestedAt: 'x' });
});

// ---- 3. Readers use typed review state -------------------------------------------------------------------

test('doneAutoBlockPatch parks a card whose old note has the phrase but no review', () => {
  const tasks = [card('doing', { brief: 'b', notes: 'awaiting boss merge' })];
  const p = doneAutoBlockPatch('w1', { act: 'done', to: 'boss', subject: 'a done', body: '', cardId: 'a' }, tasks, (to) => to === 'boss', []);
  assert.deepEqual(p, { id: 'a', notesAppend: mergeNote.MERGE_WAIT_NOTE });
});

test('standup names a card in review by its typed field, and not a card whose note only has the phrase', () => {
  const fleet = { agents: [{ id: 'god', isGod: true, breaker: 'healthy', lastActiveSecAgo: 1, inboxBacklog: 0 }, { id: 'w1', breaker: 'healthy', lastActiveSecAgo: 1, inboxBacklog: 0 }] };
  const tasks = { tasks: [
    { id: 'typed', status: 'todo', assignee: 'w1', review: REVIEW, notes: 'done' },
    { id: 'prose', status: 'doing', assignee: 'w1', notes: 'awaiting boss merge' }
  ] };
  const problems = standupProblems(fleet, tasks);
  const line = problems.find((p) => p.startsWith('typed:'));
  assert.ok(line, `typed review card named: ${JSON.stringify(problems)}`);
  assert.doesNotMatch(line, OLD_PHRASE);
  assert.equal(problems.some((p) => p.startsWith('prose:')), false);
});

test('standup does not name a card the harness already merged while it waits for its close', () => {
  const fleet = { agents: [{ id: 'god', isGod: true, breaker: 'healthy', lastActiveSecAgo: 1, inboxBacklog: 0 }, { id: 'w1', breaker: 'healthy', lastActiveSecAgo: 1, inboxBacklog: 0 }] };
  const merged = { ...REVIEW, merged: { head: 'abc12345', target: 'lime/local' } };
  const problems = standupProblems(fleet, { tasks: [{ id: 'm', status: 'todo', assignee: 'w1', review: merged, notes: 'merged abc12345 into lime/local' }] });
  assert.equal(problems.some((p) => p.startsWith('m:')), false, JSON.stringify(problems));
});

test('Unity resume: typed review holds the card; a note with the phrase alone does not', () => {
  const blocked = (extra) => ({ id: 'c1', status: 'blocked', assignee: 'a1', ...extra });
  const held = cardResumeRefusal(blocked({ review: REVIEW }), 'a1');
  assert.ok(held);
  assert.doesNotMatch(held, OLD_PHRASE);
  assert.equal(cardResumeRefusal(blocked({ notes: 'done work\nawaiting boss merge' }), 'a1'), null);
});

test('blockedWork: a card in review waits; a note with the phrase alone is the agent\'s to act on', () => {
  const byId = new Map();
  assert.equal(blockedWork({ id: 'c1', status: 'blocked', review: REVIEW, notes: 'x' }, byId), null);
  assert.notEqual(blockedWork({ id: 'c2', status: 'blocked', notes: 'awaiting boss merge' }, byId), null);
});

test('isHeldByOtherReason: typed review holds; a note with the phrase alone does not', () => {
  assert.equal(isHeldByOtherReason({ id: 'c', status: 'blocked', review: REVIEW }), true);
  assert.equal(isHeldByOtherReason({ id: 'c', status: 'blocked', notes: 'awaiting boss merge' }), false);
});

test('session close: a worked card in review is finished; a note with the phrase alone is not', () => {
  let finishedCards = [];
  const nudger = new TodoNudger({ facts: () => ({ eligible: true, cards: [], memoryUpdated: true, finishedCards }), nudge: () => true, ignored: () => {} });
  nudger.begin('w1', ['c1'], ['c1']);
  nudger.noteDone('w1');
  finishedCards = [{ id: 'c1', status: 'todo', brief: 'b', notes: 'awaiting boss merge' }];
  assert.equal(nudger.finished('w1'), false);
  finishedCards = [{ id: 'c1', status: 'todo', brief: 'b', review: REVIEW }];
  assert.equal(nudger.finished('w1'), true);
  nudger.cancelAll();
});

function hiveRootWith(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2397-'));
  t.after(() => rmTree(home));
  fs.writeFileSync(path.join(home, 'tasks.json'), JSON.stringify({ tasks: cards }));
  return home;
}

test('ask_lime: the in-review warning keys on typed review, and does not say "awaiting boss merge"', (t) => {
  const ask = (root) => askLime({ hiveRoot: root, agentId: 'boss', cardId: 'c', kind: 'decision', questionMd: '**Ship the title screen?** The card is done.', answers: 'yes_no', writeFileFn: () => {} });
  const typed = ask(hiveRootWith(t, [{ id: 'c', status: 'todo', assignee: 'w1', review: REVIEW, notes: 'done' }]));
  assert.equal(typed.ok, true, typed.error);
  assert.ok(typed.warning, 'a card in review warns that the answer will not merge');
  assert.doesNotMatch(typed.warning, OLD_PHRASE);
  const prose = ask(hiveRootWith(t, [{ id: 'c', status: 'doing', assignee: 'w1', notes: 'awaiting boss merge' }]));
  assert.equal(prose.ok, true, prose.error);
  assert.equal(prose.warning, undefined);
});

// ---- 4. Through the hive: done, merge note rewrite, answer routing --------------------------------------------

async function hiveWith(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2397-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(tasks.map((x) => ({ title: x.id, dependsOn: [], createdAt: '2026-12-09T00:00:00Z', project: 'WWR', assignee: 'w1', ...x })));
  return { hive, home, get: (id) => hive.tasks().tasks.find((x) => x.id === id) };
}

test('a worker done parks its card with typed review and the named waiting note', async (t) => {
  const f = await hiveWith(t, [{ id: 'c1', status: 'doing', brief: 'did it', steps: [{ title: 'work', kind: 'code' }] }]);
  fs.writeFileSync(path.join(f.home, 'hive', 'agents', 'w1', 'outbox', 'a-done.json'),
    JSON.stringify({ act: 'done', to: 'boss', subject: 'c1 done', body: 'finished' }));
  f.hive.routeOnce();
  const c = f.get('c1');
  assert.ok(c.review, 'typed review set');
  assert.ok(String(c.notes).startsWith(mergeNote.MERGE_WAIT_NOTE), 'the worker done summary follows in the notes (card 795)');
});

test('a merged card\'s waiting note is rewritten to the merge line (new note and old phrase alike)', async (t) => {
  const head = 'abcdef0123456789abcdef0123456789abcdef01';
  const f = await hiveWith(t, [
    { id: 'n', status: 'todo', notes: `tests ok\n${mergeNote.MERGE_WAIT_NOTE}` },
    { id: 'o', status: 'todo', notes: 'tests ok\nawaiting boss merge (auto: done message)' }
  ]);
  f.hive.markCardMerged('n', head, 'lime/local');
  f.hive.markCardMerged('o', head, 'lime/local');
  assert.equal(f.get('n').notes, 'tests ok\nmerged abcdef01 into lime/local');
  assert.equal(f.get('o').notes, 'tests ok\nmerged abcdef01 into lime/local');
});

test('Lime\'s change answer on a card whose note only has the phrase reaches its worker; typed review keeps it with the Boss', async (t) => {
  const q = 'Bigger font?';
  const asked = { humanQA: [{ q, askedAt: '2026-12-09T09:00:00Z', a: 'make the font bigger', answeredAt: '2026-12-09T09:30:00Z' }] };
  const f = await hiveWith(t, [
    { id: 'prose', status: 'blocked', brief: 'b', notes: 'awaiting boss merge', ...asked },
    { id: 'typed', status: 'blocked', brief: 'b', notes: 'done', review: REVIEW, ...asked }
  ]);
  assert.equal(f.hive.routeHumanAnswer('prose', q, 'make the font bigger').assignee, 'w1');
  const typed = f.hive.routeHumanAnswer('typed', q, 'make the font bigger');
  assert.equal(typed.assignee, null);
  assert.equal(typed.boss, true);
});
