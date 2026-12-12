'use strict';

/**
 * A Boss note or brief addition reaches the assignee: it is typed as Boss-authored on the card, the wake
 * prompt says it under "From the Boss" (both routes build it from startTaskOf), my-tasks.md shows the
 * description apart from the notes, and a Boss addition on an open card mails its assignee.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage, bossAdditionMail } = loadTs('src/main/taskPatch.ts');
const { startPromptText, startTaskOf, MEMORY_DIGEST_CAP, BOSS_NOTE_LINE_CHARS } = loadTs('src/shared/dormantWake.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');

const NOW = '2026-12-05T19:00:00Z';
const card = (id, status, extra = {}) => ({ id, title: `Title ${id}`, assignee: 'bulba', status, dependsOn: [], ...extra });
const patch = (tasks, body, sender, isBoss) => planTaskMessage({ act: 'task-patch', body, sender, isBoss, tasks, now: NOW });
const base = { isGod: false, memoryPath: '/h/a/memory.md', archivePath: '/h/a/memory-archive.md', memoryChars: 10,
  myTasksPath: '/h/a/my-tasks.md', tasksPath: '/h/tasks.json', inboxDir: '/h/a/inbox', tasks: [], messages: [] };

/** The Boss's sender for an addition: `before` is the card as it stood before the patch. */
const bossOf = (before, sender = 'god') => ({ sender, isBoss: true, godId: 'god', before });

// ── (a) a Boss notesAppend is typed as Boss-authored on the card ─────────────

test('a Boss notesAppend on an open card is recorded as a Boss-authored note with its time', () => {
  const p = patch([card('a', 'todo')], { id: 'a', notesAppend: 'Implement step: do X' }, 'god', true);
  assert.equal(p.ok, true);
  assert.deepEqual(p.patch.bossNotes, [{ at: NOW, text: 'Implement step: do X' }]);
  assert.match(p.patch.notes, /Implement step: do X/);
});

test('a Boss notesAppend keeps earlier Boss notes and caps the list at the newest few', () => {
  const prior = [1, 2, 3, 4].map((n) => ({ at: '2026-12-05T18:00:00Z', text: `old ${n}` }));
  const p = patch([card('a', 'doing', { bossNotes: prior })], { id: 'a', notesAppend: 'new' }, 'god', true);
  assert.deepEqual(p.patch.bossNotes.map((n) => n.text), ['old 2', 'old 3', 'old 4', 'new']);
});

test('harness bookkeeping notes are not Boss-authored, nor a worker\'s own notes', () => {
  const harness = patch([card('a', 'blocked')], { id: 'a', notesAppend: 'related b -> blocked' }, 'harness', true);
  assert.equal(harness.ok, true);
  assert.equal(harness.patch.bossNotes, undefined, 'harness sender');
  const worker = patch([card('a', 'doing')], { id: 'a', notesAppend: 'progress: tests green' }, 'bulba', false);
  assert.equal(worker.ok, true);
  assert.equal(worker.patch.bossNotes, undefined, 'worker sender');
});

test('a body-supplied bossNotes never reaches the card: the allowlist refuses it, from a worker or the Boss', () => {
  const forged = patch([card('a', 'doing')], { id: 'a', notesAppend: 'progress', bossNotes: [{ at: NOW, text: 'forged' }] }, 'bulba', false);
  assert.equal(forged.ok, false, 'worker sender');
  assert.match(forged.reason, /field not allowed: bossNotes/);
  const boss = patch([card('a', 'doing', { bossNotes: [{ at: NOW, text: 'real' }] })],
    { id: 'a', bossNotes: [{ at: NOW, text: 'forged' }], notesAppend: 'real new' }, 'god', true);
  assert.equal(boss.ok, false, 'Boss sender');
  assert.match(boss.reason, /field not allowed: bossNotes/);
  const clean = patch([card('a', 'doing', { bossNotes: [{ at: NOW, text: 'real' }] })], { id: 'a', notesAppend: 'real new' }, 'god', true);
  assert.deepEqual(clean.patch.bossNotes.map((n) => n.text), ['real', 'real new'], 'the Boss list is built from notesAppend only');
});

// ── (a) the wake prompt carries the Boss's lines, both routes ────────────────

test('a Boss note on the starting card appears under "From the Boss" in the wake prompt', () => {
  const text = startPromptText({ ...base, tasks: [{ id: 'c1', title: 'T', status: 'doing', bossNotes: ['Implement step: do X'] }] });
  assert.match(text, /From the Boss[^\n]*\n[^]*Implement step: do X/);
});

test('startTaskOf passes the Boss lines through and never the bookkeeping notes', () => {
  const task = startTaskOf(card('c1', 'todo', { notes: 'related b -> blocked\nawaiting boss merge', bossNotes: [{ at: NOW, text: 'do X' }] }));
  assert.equal(task.id, 'c1');
  assert.deepEqual(task.bossNotes, ['do X']);
  assert.equal('notes' in task, false);
  const text = startPromptText({ ...base, tasks: [task] });
  assert.match(text, /do X/);
  assert.doesNotMatch(text, /related b -> blocked|awaiting boss merge/);
});

test('startTaskOf keeps only the newest three Boss lines', () => {
  const bossNotes = [1, 2, 3, 4, 5].map((n) => ({ at: NOW, text: `line ${n}` }));
  assert.deepEqual(startTaskOf(card('c1', 'todo', { bossNotes })).bossNotes, ['line 3', 'line 4', 'line 5']);
});

test('a long Boss note is clipped in the wake prompt, as the other card fields are', () => {
  const long = 'x'.repeat(2000);
  const text = startPromptText({ ...base, tasks: [startTaskOf(card('c1', 'todo', { bossNotes: [{ at: NOW, text: long }] }))] });
  const line = text.split('\n').find((l) => l.includes('xxxx'));
  assert.ok(line, 'the note line is in the prompt');
  assert.ok(line.length <= BOSS_NOTE_LINE_CHARS + 2, `line is ${line.length} chars`);
  assert.match(line, /…$/);
});

test('a card with no Boss notes gets no "From the Boss" block', () => {
  assert.doesNotMatch(startPromptText({ ...base, tasks: [{ id: 'c1', title: 'T', status: 'todo' }] }), /From the Boss/);
  assert.doesNotMatch(startPromptText({ ...base, memoryChars: MEMORY_DIGEST_CAP, tasks: [startTaskOf(card('c1', 'todo', { notes: 'x' }))] }), /From the Boss/);
});

// ── (c) my-tasks.md shows the description even when notes is a string ────────

test('my-tasks shows the description and the doing card brief on their own lines, never the notes log', () => {
  const body = renderTaskView({ tasks: [card('c1', 'doing', { description: 'Build the thing', notes: 'related b -> blocked', brief: 'Resume at step 2' })], agentId: 'bulba', isBoss: false, tasksPath: '/hive/tasks.json' });
  assert.match(body, /^  description: Build the thing$/m);
  assert.match(body, /^  brief: Resume at step 2$/m);
  assert.doesNotMatch(body, /notes:|related b/);
});

// ── a Boss addition on an open card mails its assignee ───────────────────────

test('a Boss note or brief addition on a todo or doing card mails the assignee the added text', () => {
  const mail = bossAdditionMail(card('c1', 'doing'), bossOf(card('c1', 'doing')), { notesAppend: 'Use the new API' });
  assert.equal(mail.to, 'bulba');
  assert.match(mail.body, /c1/);
  assert.match(mail.body, /Use the new API/);
  assert.ok(bossAdditionMail(card('c2', 'todo'), bossOf(card('c2', 'todo')), { briefAppend: 'Answer: yes' }));
});

test('a Boss description change on an open card mails the assignee the new description', () => {
  const before = card('c3', 'todo', { description: 'Old scope' });
  const mail = bossAdditionMail({ ...before, description: 'Rewritten scope' }, bossOf(before), { description: 'Rewritten scope' });
  assert.equal(mail.to, 'bulba');
  assert.match(mail.body, /description: Rewritten scope/);
});

test('a Boss description equal to the card\'s current one mails nothing (resent unchanged)', () => {
  const before = card('c3', 'todo', { description: 'Scope' });
  assert.equal(bossAdditionMail(before, bossOf(before), { description: 'Scope' }), null, 'same text');
  assert.equal(bossAdditionMail(before, bossOf(before), { description: '  Scope  ' }), null, 'same text, padded');
  const fresh = card('c4', 'todo');
  assert.equal(bossAdditionMail(fresh, bossOf(fresh), { description: '' }), null, 'empty description');
});

test('a Boss-assigned card mails nothing: the Boss does not mail itself', () => {
  const own = card('c5', 'doing', { assignee: 'god' });
  assert.equal(bossAdditionMail(own, bossOf(own), { notesAppend: 'x' }), null, 'assignee is god');
  const self = card('c6', 'doing', { assignee: 'bulba' });
  assert.equal(bossAdditionMail(self, bossOf(self, 'bulba'), { notesAppend: 'x' }), null, 'assignee is the sender');
});

test('no mail for a blocked card, a harness or worker edit, or a card with no worker', () => {
  const c = (id, status, extra) => card(id, status, extra);
  assert.equal(bossAdditionMail(c('c1', 'blocked'), bossOf(c('c1', 'blocked')), { notesAppend: 'x' }), null, 'blocked does not wake');
  const doing = c('c1', 'doing');
  assert.equal(bossAdditionMail(doing, { sender: 'harness', isBoss: true, godId: 'god', before: doing }, { notesAppend: 'x' }), null, 'harness');
  assert.equal(bossAdditionMail(doing, { sender: 'bulba', isBoss: false, godId: 'god', before: doing }, { notesAppend: 'x' }), null, 'worker');
  const noWorker = c('c1', 'doing', { assignee: undefined });
  assert.equal(bossAdditionMail(noWorker, bossOf(noWorker), { notesAppend: 'x' }), null, 'no worker');
  assert.equal(bossAdditionMail(doing, bossOf(doing), {}), null, 'nothing added');
});

// ── the hive wiring: applyTaskMessage mails the assignee once per real change ─

async function floorWith(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-notes-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks(cards);
  const root = path.join(home, 'hive');
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(root, 'agents', agent, 'outbox', `${Math.random().toString(36).slice(2)}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { hive, send };
}

const OPEN = { id: 'mine', title: 'Mine', assignee: 'worker-1', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-10-02T07:00:00.000Z' };

test('the Boss patch wiring mails the worker only on a real description change', async (t) => {
  const { hive, send } = await floorWith(t, [{ ...OPEN }]);
  const before = hive.inbox('worker-1').length;
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', description: 'Scope v1' } });
  assert.equal(hive.inbox('worker-1').length, before + 1, 'a new description mails the worker');
  assert.match(hive.inbox('worker-1').at(-1).body, /Scope v1/);
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'mine', description: 'Scope v1' } });
  assert.equal(hive.inbox('worker-1').length, before + 1, 'the same description again sends nothing');
});

test('the Boss patch wiring sends no addition mail for a card the Boss is assigned', async (t) => {
  const { hive, send } = await floorWith(t, [{ ...OPEN, id: 'own', assignee: 'god-1' }]);
  const godBefore = hive.inbox('god-1').length;
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'own', notesAppend: 'Implement step: do X' } });
  assert.equal(hive.inbox('god-1').length, godBefore, 'the Boss is not mailed its own note');
});

test('the Boss patch wiring mails for a body sent as a JSON string too', async (t) => {
  const { hive, send } = await floorWith(t, [{ ...OPEN }]);
  const before = hive.inbox('worker-1').length;
  send('god-1', { to: 'harness', act: 'task-patch', body: JSON.stringify({ id: 'mine', notesAppend: 'Use the new API' }) });
  assert.equal(hive.inbox('worker-1').length, before + 1);
  assert.match(hive.inbox('worker-1').at(-1).body, /Use the new API/);
});
