'use strict';

// Lime can answer a result: a reply reaches the card's assignee and the Boss with the result
// quoted, and lands in the card notes; a result can become a follow-up card. A result that asks
// for Lime's call is refused at resultsAppend, since a question belongs in humanQAAppend.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { questionShapedResult } = loadTs('src/shared/resultsFeed.ts');

const RESULT_AT = '2026-11-22T07:10:00.000Z';
const RESULT = "Palette-80 shipped. Shell Charger's shell plate shipped pale cream instead of soft lime.";

async function floor(t, { assignee = 'w1' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-results-reply-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: 'audit', title: 'Felt audit', assignee, status: 'blocked', project: 'WWR', priority: 'medium', dependsOn: [],
    notes: 'earlier note',
    results: [{ text: RESULT, label: 'check', at: RESULT_AT }, { text: 'older', label: 'answer', at: '2026-11-21T00:00:00.000Z' }]
  }]);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  return { hive, card };
}

test('a reply on a result mails the assignee and the Boss with the result quoted and the card id', async (t) => {
  const { hive } = await floor(t);
  const r = hive.replyToResult('audit', RESULT_AT, 'I want lime back on the shell plate.');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.assignee, 'w1');
  assert.equal(r.boss, true);
  for (const id of ['w1', 'god-1']) {
    const mail = hive.inbox(id);
    assert.equal(mail.length, 1, `${id} gets one message`);
    const m = mail[0];
    assert.match(m.subject, /audit/);
    assert.match(m.body, /audit/);
    assert.ok(m.body.includes(`> ${RESULT}`), 'the result text is quoted');
    assert.ok(m.body.includes('I want lime back on the shell plate.'));
  }
});

test('a reply on a done card goes to the Boss only and wakes no worker', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks(hive.tasks().tasks.map((x) => ({ ...x, status: 'done' })));
  const r = hive.replyToResult('audit', RESULT_AT, 'one more thing');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.assignee, null);
  assert.equal(r.boss, true);
  assert.equal(hive.inbox('w1').length, 0, 'the finished worker is not mailed');
  assert.equal(hive.inbox('god-1').length, 1);
});

test('a reply on a result is appended to the card notes and leaves the card status alone', async (t) => {
  const { hive, card } = await floor(t);
  assert.equal(hive.replyToResult('audit', RESULT_AT, 'lime back please').ok, true);
  const c = card('audit');
  assert.equal(c.status, 'blocked');
  assert.match(String(c.notes), /^earlier note\n/);
  assert.match(String(c.notes), /lime back please/);
  assert.match(String(c.notes), /Lime replied to result/);
});

test('a reply on a Boss-owned card mails the Boss once', async (t) => {
  const { hive } = await floor(t, { assignee: 'god-1' });
  const r = hive.replyToResult('audit', RESULT_AT, 'ok');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.assignee, null);
  assert.equal(hive.inbox('god-1').length, 1);
});

test('a reply naming no result, or an empty reply, is refused and mails nobody', async (t) => {
  const { hive, card } = await floor(t);
  assert.equal(hive.replyToResult('audit', '1999-01-01T00:00:00.000Z', 'x').ok, false);
  assert.equal(hive.replyToResult('nope', RESULT_AT, 'x').ok, false);
  assert.equal(hive.replyToResult('audit', RESULT_AT, '   ').ok, false);
  assert.equal(hive.inbox('w1').length + hive.inbox('god-1').length, 0);
  assert.equal(card('audit').notes, 'earlier note');
});

test('make follow-up card files a todo card linked to the source with the result text', async (t) => {
  const { hive, card } = await floor(t);
  const r = hive.followUpFromResult('audit', RESULT_AT, 'Put lime back.');
  assert.equal(r.ok, true, r.error);
  const f = card(r.cardId);
  assert.ok(f, 'the card exists');
  assert.equal(f.followUpOf, 'audit');
  assert.equal(f.status, 'todo');
  assert.equal(f.project, 'WWR');
  assert.equal(f.assignee, 'god-1', 'the Boss routes it');
  assert.ok(f.description.includes(RESULT));
  assert.ok(f.description.includes('Put lime back.'));
  assert.match(f.description, /audit/);
  assert.match(String(card('audit').notes), new RegExp(`follow-up.*${r.cardId}`));
  const boss = hive.inbox('god-1');
  assert.equal(boss.length, 1);
  assert.ok(boss[0].body.includes(r.cardId));
  const again = hive.followUpFromResult('audit', RESULT_AT, 'And the edge trim.');
  assert.equal(again.ok, true, again.error);
  assert.equal(again.cardId, r.cardId, 'an unrouted follow-up is extended, not duplicated');
  const extended = card(r.cardId).description;
  assert.ok(extended.includes('And the edge trim.'));
  assert.ok(extended.startsWith('Lime: Put lime back.'), `the original note stays first: ${JSON.stringify(extended.slice(0, 80))}`);
  assert.ok(extended.indexOf('Put lime back.') < extended.indexOf('And the edge trim.'), 'the new note is appended after the original');
  assert.equal(extended.split('Put lime back.').length - 1, 1, 'the original note appears once');
  assert.equal(hive.inbox('god-1').length, 2, 'the Boss is told it was extended');
  hive.patchTask(r.cardId, { status: 'doing' });
  const third = hive.followUpFromResult('audit', RESULT_AT, 'Third.');
  assert.notEqual(third.cardId, r.cardId, 'a routed follow-up gets its own card');
});

test('extending an open follow-up from a different result quotes that result, keeps the first note and files no second card', async (t) => {
  const { hive, card } = await floor(t);
  const OLDER_AT = '2026-11-21T00:00:00.000Z';
  const first = hive.followUpFromResult('audit', RESULT_AT, 'Put lime back.');
  assert.equal(first.ok, true, first.error);
  const before = hive.tasks().tasks.length;
  const ext = hive.followUpFromResult('audit', OLDER_AT, 'Also the older answer was wrong.');
  assert.equal(ext.ok, true, ext.error);
  assert.equal(ext.cardId, first.cardId, 'same card extended');
  assert.equal(hive.tasks().tasks.length, before, 'no second card');
  assert.equal(card(first.cardId + '-2'), undefined);
  const d = card(first.cardId).description;
  assert.ok(d.startsWith('Lime: Put lime back.'), 'the first note stays first');
  assert.ok(d.includes(RESULT), 'the original quote stays');
  assert.ok(d.includes('Also the older answer was wrong.'));
  assert.ok(d.includes(`From the result of ${OLDER_AT}:`), 'names the new result');
  assert.ok(d.includes('> older'), 'quotes the new result text');
  assert.ok(d.indexOf('Put lime back.') < d.indexOf('Also the older answer was wrong.'));
  assert.match(String(card('audit').notes), new RegExp(`added to follow-up ${first.cardId}.*${OLDER_AT}`));
  const mail = hive.inbox('god-1').find((m) => /extended/.test(m.subject));
  assert.ok(mail, 'the Boss is told it was extended');
  assert.ok(mail.body.includes('Also the older answer was wrong.'));
});

test("a follow-up puts Lime's note first in the card description and the Boss message, above the quoted result", async (t) => {
  const { hive, card } = await floor(t);
  const note = 'Make the chevron art match the selected state, not the hover one.';
  const r = hive.followUpFromResult('audit', RESULT_AT, `  ${note}\n`);
  assert.equal(r.ok, true, r.error);
  const d = card(r.cardId).description;
  assert.ok(d.startsWith(`Lime: ${note}`), `description starts with the note: ${JSON.stringify(d.slice(0, 80))}`);
  assert.ok(d.indexOf(note) < d.indexOf(RESULT), 'note above the quoted result');
  const body = hive.inbox('god-1')[0].body;
  assert.ok(body.startsWith(`Lime: ${note}`), `boss body starts with the note: ${JSON.stringify(body.slice(0, 80))}`);
  assert.ok(body.indexOf(RESULT) > body.indexOf(note), 'boss body quotes the result below the note');
  assert.ok(body.includes(r.cardId));
});

test('a follow-up with no note is refused and files nothing', async (t) => {
  const { hive } = await floor(t);
  const before = hive.tasks().tasks.length;
  for (const empty of ['', '   \n\t ']) {
    const r = hive.followUpFromResult('audit', RESULT_AT, empty);
    assert.equal(r.ok, false);
    assert.match(String(r.error), /note/i);
  }
  assert.equal(hive.tasks().tasks.length, before, 'no card filed');
  assert.equal(hive.inbox('god-1').length, 0, 'no Boss mail');
});

test('question-shaped result text is detected; plain reports are not', () => {
  for (const q of [
    "Shell plate shipped cream; say so if you want lime back.",
    'Want the lime back?',
    'Let me know if you prefer B.',
    'Do you want me to keep the old one?',
    'Should I revert it?',
    'Tell me if this reads wrong.'
  ]) assert.ok(questionShapedResult(q), q);
  for (const ok of [
    RESULT,
    'Merged b; the plate is lime now, as you asked.',
    'See [log](file:///tmp/a.log?x=1) for details.',
    'All 1290 tests pass.'
  ]) assert.equal(questionShapedResult(ok), null, ok);
});

test('resultsAppend refuses a question-shaped result and points at humanQAAppend', () => {
  const tasks = [{ id: 'c', title: 'C', status: 'doing', assignee: 'w1', dependsOn: [], priority: 'medium', project: 'PokeCamp' }];
  const plan = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks, now: RESULT_AT, closingTime: false,
    body: { id: 'c', resultsAppend: { text: 'Plate shipped cream; say so if you want lime back.', label: 'check' } } });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /humanQAAppend/);
  const fine = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks, now: RESULT_AT, closingTime: false,
    body: { id: 'c', resultsAppend: { text: RESULT, label: 'check' } } });
  assert.equal(fine.ok, true, fine.reason);
});

test('ask_lime kind result refuses question-shaped text and points at kind decision', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-results-reply-ask-'));
  t.after(() => rmTree(dir));
  const res = askLime({ hiveRoot: path.join(dir, 'hive'), agentId: 'god', cardId: 'c', outboxDir: dir,
    kind: 'result', label: 'check', questionMd: '**Plate shipped cream.** Say so if you want lime back.' });
  assert.equal(res.ok, false);
  assert.match(res.error, /decision/);
});
