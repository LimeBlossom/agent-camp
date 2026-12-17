'use strict';

// camp-snip-start-now-or-backlog: the snip note offers Start now and Backlog.
// Start now files the usual todo card for the boss; Backlog files the same card
// already shelved (blocked + backloggedAt) and mails nobody.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const { fileSnipCard } = loadTs('src/main/snipCard.ts');
const { VALID_PROJECTS } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { createSnipSession } = loadTs('src/main/snipSession.ts');
const { isBacklogged } = loadTs('src/shared/backlog.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-snip-mode-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  return hive;
}

const CONTEXT = { window: { title: 'App' }, kind: 'other', logs: [], errors: [] };
const SNIP = { note: 'Fix this', png: Buffer.from('P'), context: CONTEXT, now: new Date('2026-12-01T20:00:00Z') };
const card = (hive, id) => hive.tasks().tasks.find((c) => c.id === id);

test('mode start (and no mode) files the todo card and mails the boss', async (t) => {
  for (const input of [{ ...SNIP, mode: 'start' }, SNIP]) {
    const hive = await floor(t);
    const out = fileSnipCard(hive, input, { validProjects: VALID_PROJECTS });
    const c = card(hive, out.cardId);
    assert.equal(c.status, 'todo');
    assert.equal(c.backloggedAt, undefined);
    assert.equal(hive.inbox('god-1').length, 1);
  }
});

test('mode backlog files the same card shelved, in the Backlog, and wakes nobody', async (t) => {
  const hive = await floor(t);
  const out = fileSnipCard(hive, { ...SNIP, mode: 'backlog' }, { validProjects: VALID_PROJECTS });
  assert.equal(out.ok, true);
  const c = card(hive, out.cardId);
  assert.equal(c.title, 'Fix this');
  assert.equal(c.backloggedAt, SNIP.now.toISOString());
  assert.equal(isBacklogged(c), true);
  assert.equal(c.status, 'todo');
  assert.ok(c.backloggedAt);
  assert.equal(c.assignee, 'god-1');
  assert.ok(c.attachments.length >= 2);
  assert.equal(hive.inbox('god-1').length, 0, 'a shelved snip mails no one');
});

test('the session passes the chosen mode to filing; a plain string note means start', async () => {
  for (const [ask, want] of [[{ note: 'a', mode: 'backlog' }, 'backlog'], [{ note: 'a', mode: 'start' }, 'start'], ['a', 'start']]) {
    const filed = [];
    const session = createSnipSession({
      stack: async () => [], pickRegion: async () => ({ rect: { x: 0, y: 0, width: 1, height: 1 }, png: Buffer.from('i') }),
      context: async () => CONTEXT, askNote: async () => ask,
      file: (i) => { filed.push(i); return { ok: true, cardId: 'x' }; }, log: () => {}, now: () => new Date()
    });
    await session.start();
    assert.equal(filed[0].note, 'a');
    assert.equal(filed[0].mode ?? 'start', want);
  }
});

test('IPC carries the mode, and a bad mode falls back to start', () => {
  assert.match(read('src/preload/index.ts'), /snipNoteSubmit: \(text: string, mode: 'start' \| 'backlog', priority\?: string\)[^\n]*ipcRenderer\.send\('snip:noteSubmit', text, mode, priority\)/);
  const main = read('src/main/snip.ts');
  assert.match(main, /'snip:noteSubmit', \(evt, text: unknown, mode: unknown, priority: unknown\)/);
  assert.match(main, /mode === 'backlog'/);
});

test('the note shows Start now (primary), Backlog and Discard, no File button; keyboard submit is Start now', () => {
  const src = read('src/renderer/src/snip/SnipNote.tsx');
  assert.ok(!src.includes('snip.file'));
  assert.match(src, /variant="primary"[^>]*onClick=\{\(\) => submit\('start'\)\}>\{t\('snip\.startNow'\)\}/);
  assert.match(src, /variant="secondary"[^>]*onClick=\{\(\) => submit\('backlog'\)\}>\{t\('snip\.backlog'\)\}/);
  assert.match(src, /t\('snip\.discard'\)/);
  assert.match(src, /action === 'submit'\) submit\('start'\)/);
});

test('i18n: startNow and backlog in en, zh-CN and ar; file key gone', () => {
  for (const l of ['en', 'zh-CN', 'ar']) {
    const snip = JSON.parse(read(`src/renderer/src/i18n/locales/${l}.json`)).snip;
    assert.ok(snip.startNow && snip.backlog && snip.discard, l);
    assert.equal(snip.file, undefined, l);
  }
});
