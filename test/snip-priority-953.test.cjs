'use strict';

// Snip dialog priority dropdown: Boss Decides (default) keeps today's inform that asks for a
// priority; an explicit High/Medium/Low sets the card priority and the inform says it is set.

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
const { SNIP_PRIORITY_CHOICES, SNIP_PRIORITY_LABELS, DEFAULT_SNIP_PRIORITY_CHOICE, snipSetPriority } = loadTs('src/shared/snip.ts');

const CONTEXT = { window: { title: 'App' }, kind: 'other', logs: [], errors: [] };
const SNIP = { note: 'Fix this', png: Buffer.from('P'), context: CONTEXT, now: new Date('2026-12-01T20:00:00Z') };

async function file(t, extra) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-snip-prio-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const sent = [];
  const send = hive.send.bind(hive);
  hive.send = (m, ...r) => { sent.push(m); return send(m, ...r); };
  const out = fileSnipCard(hive, { ...SNIP, ...extra }, { validProjects: VALID_PROJECTS });
  assert.equal(out.ok, true);
  return { card: hive.tasks().tasks.find((c) => c.id === out.cardId), sent };
}

test('Boss Decides (default): no Lime priority, inform asks for one', async (t) => {
  const { card, sent } = await file(t, {});
  assert.equal(card.priority, 'medium');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Set its project, assignee and priority/);
  assert.doesNotMatch(sent[0].body, /already set/);
});

test('explicit low: card priority low, inform says it is set', async (t) => {
  const { card, sent } = await file(t, { priority: 'low' });
  assert.equal(card.priority, 'low');
  assert.match(sent[0].body, /priority is already set to low by Lime/);
  assert.doesNotMatch(sent[0].body, /Set its project, assignee and priority/);
});

test('the dropdown offers the four choices with Boss Decides selected by default', () => {
  assert.deepEqual([...SNIP_PRIORITY_CHOICES], ['boss', 'high', 'medium', 'low']);
  assert.equal(DEFAULT_SNIP_PRIORITY_CHOICE, 'boss');
  assert.equal(SNIP_PRIORITY_LABELS.boss, 'Boss Decides');
});

test('SnipNote renders the dropdown: four options, Boss Decides selected', () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  globalThis.React = React; // load-ts compiles JSX to classic React.createElement
  const { SnipNote } = loadTs('src/renderer/src/snip/SnipNote.tsx');
  const html = renderToStaticMarkup(React.createElement(SnipNote));
  const select = html.match(/<select[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(select, 'a select is rendered');
  const options = [...select[1].matchAll(/<option([^>]*)>([^<]*)<\/option>/g)];
  assert.deepEqual(options.map((o) => o[1].match(/value="([^"]*)"/)[1]), ['boss', 'high', 'medium', 'low']);
  assert.deepEqual(options.map((o) => o[2]), ['Boss Decides', 'High', 'Medium', 'Low']);
  const selected = options.filter((o) => /selected/.test(o[1]));
  assert.equal(selected.length, 1);
  assert.equal(selected[0][2], 'Boss Decides');
});

test('unknown priorities fall back to Boss Decides; session carries the priority to file', async () => {
  assert.equal(snipSetPriority('boss'), undefined);
  assert.equal(snipSetPriority('urgent'), undefined);
  assert.equal(snipSetPriority('high'), 'high');
  const filed = [];
  const session = createSnipSession({
    stack: async () => [], pickRegion: async () => ({ rect: { x: 0, y: 0, width: 5, height: 5 }, png: Buffer.from('P') }),
    context: async () => CONTEXT, askNote: async () => ({ note: 'a', mode: 'start', priority: 'low' }),
    file: (i) => { filed.push(i); return { ok: true, cardId: 'x' }; }, log: () => {}, now: () => new Date()
  });
  await session.start();
  assert.equal(filed[0].priority, 'low');
});

test('en.json carries a label for every priority choice', () => {
  const en = JSON.parse(fs.readFileSync('src/renderer/src/i18n/locales/en.json', 'utf8'));
  for (const c of ['boss', 'high', 'medium', 'low']) assert.ok(en.snip['priority_' + c], c);
  assert.ok(en.snip.priority);
});
