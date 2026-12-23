'use strict';

// card 2422: the desktop ASK ME tab sorts newest/oldest like the phone page (card 2148), through the
// same comparator (sortByDate/compareByDate) and the same stored-preference rule (askSortOrDefault).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const loadTs = require('../test-support/load-ts.cjs');
const { page, tick } = require('../test-support/phone-page-dom.cjs');

const tasksFilter = loadTs('src/shared/tasksFilter.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const en = require('../src/renderer/src/i18n/locales/en.json');

const ROOT = path.resolve(__dirname, '..');
const TAB_PATH = path.join(ROOT, 'src/renderer/src/components/AskMeTab.tsx');
const TAB = fs.readFileSync(TAB_PATH, 'utf8');

// A mixed fixture: an answered earlier entry, a dismissed one, an undated ask, an unparseable one,
// and asks in neither creation nor ask order.
const CARDS = [
  { id: 'c-mid', title: 'Middle Ask', status: 'blocked', project: 'PokeCamp', humanQA: [
    { q: 'Earlier?', a: 'yes', askedAt: '2026-12-01T00:00:00.000Z' },
    { q: 'Middle?', askedAt: '2026-12-05T12:00:00.000Z' }] },
  { id: 'c-bad', title: 'Garbled Ask', status: 'todo', project: 'WWR', humanQA: [{ q: 'Garbled?', askedAt: 'not-a-date' }] },
  { id: 'c-old', title: 'Oldest Ask', status: 'doing', project: 'PokeCamp', humanQA: [{ q: 'Oldest?', askedAt: '2026-12-03T08:00:00.000Z' }] },
  { id: 'c-none', title: 'Undated Ask', status: 'blocked', project: 'WWR', humanQA: [{ q: 'Undated?' }] },
  { id: 'c-new', title: 'Newest Ask', status: 'blocked', project: 'WWR', humanQA: [
    { q: 'Dropped?', dismissedAt: '2026-12-08T00:00:00.000Z', askedAt: '2026-12-08T00:00:00.000Z' },
    { q: 'Newest?', askedAt: '2026-12-07T02:00:00.000Z' }] },
];

const openEntry = (c) => c.humanQA.slice().reverse().find((e) => !e.a && !e.dismissedAt);

/** What the phone server sends: one row per open ask (phone.ts). */
const PHONE_STATE = {
  live: true,
  agents: [],
  asks: CARDS.map((c) => ({ id: c.id, title: c.title, assignee: '', project: c.project, q: openEntry(c).q, askedAt: openEntry(c).askedAt })),
  board: [],
};

/** The desktop list, ordered by the call AskMeTab makes (pinned by the source test below). */
function desktopTitles(sort) {
  return tasksFilter.sortByDate(CARDS.filter((c) => !!openEntry(c)), sort, (t) => openEntry(t)?.askedAt).map((c) => c.title);
}

async function phoneTitles(sort) {
  const p = page([PHONE_STATE]);
  await tick(); await tick();
  p.tab('ask');
  const btn = p.all('asort-btn').find((b) => b.dataset.sort === sort);
  assert.ok(btn, 'phone has a ' + sort + ' sort button');
  btn.onclick();
  return p.all('card').map((card) => card.all((n) => n.className && n.className.includes('name'))[0].textContent);
}

/** AskMeTab.tsx compiled with its imports stubbed, for its pure exports and the sort control. */
function loadTab(lang = en) {
  const out = ts.transpileModule(TAB, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const mod = { exports: {} };
  const lookup = (k) => k.split('.').reduce((o, p) => (o ? o[p] : undefined), lang);
  const req = (name) => {
    if (name === 'react') return React;
    if (name === 'react-i18next') return { useTranslation: () => ({ t: (k) => lookup(k) ?? k }) };
    if (name === '@shared/tasksFilter') return tasksFilter;
    return {};
  };
  new Function('React', 'module', 'exports', 'require', out)(React, mod, mod.exports, req);
  return mod.exports;
}

test('desktop and phone order the same mixed fixture the same way, for each setting', async () => {
  const expected = {
    newest: ['Newest Ask', 'Middle Ask', 'Oldest Ask', 'Garbled Ask', 'Undated Ask'],
    oldest: ['Oldest Ask', 'Middle Ask', 'Newest Ask', 'Garbled Ask', 'Undated Ask'],
  };
  for (const sort of tasksFilter.DATE_SORTS) {
    assert.deepEqual(desktopTitles(sort), expected[sort], 'desktop ' + sort);
    assert.deepEqual(await phoneTitles(sort), expected[sort], 'phone ' + sort);
  }
});

test('AskMeTab orders its list with the shared sortByDate on each card open ask, not a sorter of its own', () => {
  assert.match(TAB, /sortByDate\(tasks\.filter\(waitsOnHuman\), askSort, \(t\) => openQuestion\(t\)\?\.askedAt\)/);
  assert.doesNotMatch(TAB, /compareByNewestAsk|askMeOrder/);
  assert.equal(fs.existsSync(path.join(ROOT, 'src/renderer/src/components/askMeOrder.ts')), false, 'the second sorter is gone');
  // A card's humanQA history stays chronological: only the outer list is sorted.
  assert.doesNotMatch(TAB, /\.reverse\(\)/);
});

test('one stored-preference rule: newest unless oldest was chosen, on both views', () => {
  const { askSortOrDefault } = tasksFilter;
  assert.equal(askSortOrDefault('oldest'), 'oldest');
  assert.equal(askSortOrDefault('newest'), 'newest');
  assert.equal(askSortOrDefault(null), 'newest');
  assert.equal(askSortOrDefault('bogus'), 'newest');
  const { dateSortOrDefault } = tasksFilter;
  assert.equal(dateSortOrDefault('priority'), 'newest', 'the phone rule ignores the desktop-only priority');
  assert.ok(PHONE_PAGE.includes(dateSortOrDefault.toString()), 'phone page embeds the date-only rule');
  assert.match(TAB, /askSortOrDefault\(window\.localStorage\.getItem\(ASK_SORT_KEY\)\)/);
});

test('desktop sort control: same words as the phone, current setting lit, click picks the other', () => {
  const { AskSortControl } = loadTab();
  assert.equal(typeof AskSortControl, 'function', 'AskMeTab exports AskSortControl');
  const picked = [];
  const el = AskSortControl({ sort: 'newest', onChange: (s) => picked.push(s) });
  const html = ReactDOMServer.renderToStaticMarkup(el);
  const phoneWords = tasksFilter.DATE_SORTS.map((id) => tasksFilter.SORT_LABELS[id]);
  assert.deepEqual(phoneWords, ['Newest first', 'Oldest first']);
  for (const w of phoneWords) assert.ok(html.includes('>' + w + '<'), 'desktop shows ' + w);
  assert.ok(html.includes('Sort:'), 'same row label as the phone');
  assert.ok(PHONE_PAGE.includes("'Sort:'"));
  assert.match(html, /aria-pressed="true"[^>]*>Newest first</);
  assert.match(html, /aria-pressed="false"[^>]*>Oldest first</);
  // Find the oldest button in the element tree and click it.
  const buttons = [];
  const walk = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) return n.forEach(walk); if (n.type === 'button') buttons.push(n); walk(n.props && n.props.children); };
  const expand = (n) => (n && typeof n.type === 'function' ? expand(n.type(n.props)) : n);
  const deep = (n) => { if (Array.isArray(n)) return n.map(deep); n = expand(n); if (n && n.props && n.props.children) return { ...n, props: { ...n.props, children: deep(n.props.children) } }; return n; };
  walk(deep(el));
  const oldest = buttons.find((b) => JSON.stringify(b.props.children).includes('Oldest first'));
  oldest.props.onClick();
  assert.deepEqual(picked, ['oldest']);
});
