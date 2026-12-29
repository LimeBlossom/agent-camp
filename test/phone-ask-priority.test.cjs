'use strict';

// camp-phone-ask-priority-sort: the phone's ASK ME offers the desktop's Newest / Oldest / Priority sort,
// orders and scores through src/shared/askPriority.ts, and shows the breakdown on a tap.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { page, tick } = require('../test-support/phone-page-dom.cjs');

const { ASK_SORTS } = loadTs('src/shared/tasksFilter.ts');
const { askPriority, sortAsksByPriority } = loadTs('src/shared/askPriority.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n) => new Date(Date.now() + n * DAY).toISOString();
const ask = (q, askedAt) => ({ q, askedAt });

// Priority order differs from both date orders: the due, blocking and merge cards are not the newest.
const CARDS = [
  { id: 'c-new', title: 'Newest low', status: 'blocked', priority: 'low', humanQA: [ask('New?', '2026-12-09T00:00:00.000Z')] },
  { id: 'c-due', title: 'Due soon', status: 'blocked', priority: 'high', deadline: inDays(5), humanQA: [ask('First?', '2026-12-01T00:00:00.000Z'), ask('Due?', '2026-12-02T00:00:00.000Z')] },
  { id: 'c-blk', title: 'Blocks two', status: 'blocked', priority: 'medium', humanQA: [ask('Blocks?', '2026-12-03T00:00:00.000Z')] },
  { id: 'c-mrg', title: 'Merge medium', status: 'blocked', priority: 'medium', approveAction: { kind: 'merge' }, humanQA: [ask('Merge?', '2026-12-04T00:00:00.000Z')] },
  { id: 'c-med', title: 'Plain medium', status: 'blocked', priority: 'medium', humanQA: [ask('Plain?', '2026-12-05T00:00:00.000Z')] },
  { id: 'w-1', title: 'Waits 1', status: 'todo', dependsOn: ['c-blk'] },
  { id: 'w-2', title: 'Waits 2', status: 'done', dependsOn: ['c-blk'] },
  { id: 'w-3', title: 'Waits 3', status: 'todo', dependsOn: ['w-1'] },
];

const openEntry = (c) => (c.humanQA ?? []).slice().reverse().find((e) => !e.a && !e.dismissedAt);
const waiting = () => CARDS.filter((c) => c.status !== 'done' && !!openEntry(c));
const desktopOrder = () => sortAsksByPriority(waiting(), CARDS, Date.now(), openEntry).map((c) => c.title);
const prioOf = (id) => askPriority(CARDS.find((c) => c.id === id), openEntry(CARDS.find((c) => c.id === id)), CARDS, Date.now());

const snapshot = () => ({ ...phoneSnapshot({ state: () => null, tasks: () => ({ tasks: CARDS }) }, 'test'), live: true });

async function boot(opts) {
  const p = page([snapshot()], opts);
  await tick(); await tick();
  p.tab('ask');
  return p;
}
const cards = (p) => p.all('card');
const titleOf = (card) => card.all((n) => n.className && n.className.split(' ').includes('name'))[0].textContent;
/** A card's rows sit together, so the per-card order is the titles with repeats folded. */
const order = (p) => cards(p).map(titleOf).filter((t, i, all) => all[i - 1] !== t);
const sortBtn = (p, mode) => p.all('asort-btn').find((b) => b.dataset.sort === mode);
const badges = (p) => p.all('prio-badge');

test('the phone offers every ASK_SORTS entry', async () => {
  const p = await boot();
  assert.deepEqual(p.all('asort-btn').map((b) => b.dataset.sort), [...ASK_SORTS]);
  assert.equal(sortBtn(p, 'priority').textContent, 'Priority');
});

test('phone and desktop give the same priority order, a card\'s asks oldest first', async () => {
  const p = await boot();
  sortBtn(p, 'priority').onclick();
  assert.deepEqual(order(p), desktopOrder());
  assert.equal(cards(p).length, 6);
  const due = cards(p).filter((c) => titleOf(c) === 'Due soon').map((c) => c.textContent);
  assert.match(due[0], /First\?/);
  assert.match(due[1], /Due\?/);
});

test('the Priority choice survives a reload', async () => {
  const kept = new Map();
  const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)) };
  const p = await boot({ storage });
  sortBtn(p, 'priority').onclick();
  assert.equal(kept.get('md-phone-askSort'), 'priority');
  const again = await boot({ storage });
  assert.match(sortBtn(again, 'priority').className, / on$/);
  assert.deepEqual(order(again), desktopOrder());
});

test('each ask shows the desktop score, and a tap opens the breakdown', async () => {
  const p = await boot();
  const card = cards(p).find((c) => titleOf(c) === 'Blocks two');
  const badge = card.all((n) => n.className === 'prio-badge')[0];
  const prio = prioOf('c-blk');
  assert.equal(badge.textContent, String(prio.score));
  const why = card.all((n) => n.className === 'muted prio-why')[0];
  assert.equal(why.hidden, true);
  badge.onclick();
  assert.equal(why.hidden, false);
  assert.equal(why.textContent, prio.breakdown);
  assert.match(why.textContent, /blocks 3/);
  // Another redraw of the list keeps it open.
  sortBtn(p, 'priority').onclick();
  const moved = cards(p).find((c) => titleOf(c) === 'Blocks two');
  assert.equal(moved.all((n) => n.className === 'muted prio-why')[0].hidden, false);
  moved.all((n) => n.className === 'prio-badge')[0].onclick();
  assert.equal(moved.all((n) => n.className === 'muted prio-why')[0].hidden, true);
  assert.equal(badges(p).length, 6);
});

test('a score change keeps the ask node, so a pasted key survives the poll', async () => {
  const secret = { id: 'c-key', title: 'Needs key', status: 'blocked', priority: 'medium', humanQA: [{ ...ask('Key?', '2026-12-06T00:00:00.000Z'), secret: 'apikey:openai' }] };
  const before = [secret];
  const after = [secret, { id: 'w-k', title: 'Waits on key', status: 'todo', dependsOn: ['c-key'] }];
  const snap = (tasks) => ({ ...phoneSnapshot({ state: () => null, tasks: () => ({ tasks }) }, 'test'), live: true });
  const p = page([snap(before), snap(after)]);
  await tick(); await tick();
  p.tab('ask');
  const badge = () => badges(p)[0];
  const input = () => p.main.all((n) => n.tagName === 'INPUT')[0];
  const oldScore = badge().textContent;
  input().value = 'sk-pasted';
  badge().onclick();
  await p.poll();
  const now = askPriority(secret, openEntry(secret), after, Date.now());
  assert.notEqual(String(now.score), oldScore);
  assert.equal(input().value, 'sk-pasted');
  assert.equal(badge().textContent, String(now.score));
  assert.match(badge().attrs['aria-label'], new RegExp(now.breakdown));
  const why = p.all('prio-why')[0];
  assert.equal(why.textContent, now.breakdown);
  assert.equal(why.hidden, false);
});

test('a tap on one ask of a card opens and closes the breakdown on all of its rows', async () => {
  const p = await boot();
  const rows = () => cards(p).filter((c) => titleOf(c) === 'Due soon');
  const hidden = () => rows().map((c) => c.all((n) => n.className === 'muted prio-why')[0].hidden);
  const tap = (i) => rows()[i].all((n) => n.className === 'prio-badge')[0].onclick();
  tap(0);
  assert.deepEqual(hidden(), [false, false]);
  tap(1);
  assert.deepEqual(hidden(), [true, true]);
});
