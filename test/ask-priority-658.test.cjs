'use strict';

// card 658: every open ASK ME entry gets a computed priority (timing + importance + blocked cards),
// derived at read time from card data. Age is never an input. The ASK ME tab sorts New or Priority.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const { askPriority, sortAsksByPriority, ASK_TIMING_MAX } = loadTs('src/shared/askPriority.ts');
const tasksFilter = loadTs('src/shared/tasksFilter.ts');

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const inDays = (d) => new Date(NOW + d * DAY).toISOString();
const ask = (askedAt = '2026-12-20T00:00:00.000Z') => ({ q: 'Which?', askedAt });
const card = (id, extra = {}) => ({ id, title: id, status: 'blocked', priority: 'medium', humanQA: [ask()], ...extra });
const score = (c, tasks = [c], at = NOW) => askPriority(c, c.humanQA[c.humanQA.length - 1], tasks, at).score;

test('score: each input alone, importance next > high > medium > low', () => {
  const s = ['next', 'high', 'medium', 'low'].map((p) => score(card('a', { priority: p })));
  assert.deepEqual(s, [...s].sort((x, y) => y - x));
  assert.equal(new Set(s).size, 4);
});

const openOf = (c) => c.humanQA[c.humanQA.length - 1];
const order = (...cards) => sortAsksByPriority(cards, cards, NOW, openOf).map((c) => c.id);
const mergeAsk = (id, extra = {}, open = ask()) => card(id, { humanQA: [open], approveAction: { q: open.q, askedAt: open.askedAt }, ...extra });

test('a merge ask goes before an equal question of its level, even a newer one; a stale approveAction does not count', () => {
  const plain = card('plain', { humanQA: [ask('2026-12-21T00:00:00.000Z')] });
  const merge = mergeAsk('merge');
  const stale = card('stale', { approveAction: { q: 'Which?', askedAt: '2026-01-01T00:00:00.000Z' } });
  assert.equal(score(merge), score(plain));
  assert.deepEqual(order(stale, plain, merge), ['merge', 'plain', 'stale']);
});

test('a merge ask never passes a card of a higher level that it would not pass as a question', () => {
  const high = card('high', { priority: 'high' });
  const deadlines = [undefined, 2, 6, 10, 30, 60];
  for (const days of deadlines) for (const waiting of [0, 1, 2, 3]) {
    const extra = days === undefined ? {} : { deadline: inDays(days) };
    const deps = Array.from({ length: waiting }, (_, i) => ({ id: `d${i}`, status: 'todo', dependsOn: ['m'] }));
    const place = (m) => sortAsksByPriority([m, high], [m, high, ...deps], NOW, openOf).map((c) => c.id);
    assert.deepEqual(place(mergeAsk('m', extra)), place(card('m', extra)), `due in ${days} days, ${waiting} waiting`);
  }
});

test('at an equal score the higher level goes first, so the merge tie-break stays inside one level', () => {
  // An overdue medium card scores 20 + 40 + 6, a high card due in two days 30 + 30 + 6.
  const overdue = { deadline: inDays(-1) };
  const high = card('high', { priority: 'high', deadline: inDays(2), humanQA: [ask('2026-12-19T00:00:00.000Z')] });
  const merge = mergeAsk('merge', overdue, ask('2026-12-18T00:00:00.000Z'));
  const plain = card('plain', { ...overdue, humanQA: [ask('2026-12-20T00:00:00.000Z')] });
  const cards = [plain, merge, high];
  assert.equal(score(high), score(plain), 'the fixture ties');
  assert.deepEqual(sortAsksByPriority(cards, cards, NOW, openOf).map((c) => c.id), ['high', 'merge', 'plain']);
});

test('score: askedat-only difference scores equal, age is not an input', () => {
  const old = card('a', { humanQA: [ask('2026-01-01T00:00:00.000Z')] });
  const fresh = card('a', { humanQA: [ask('2026-12-21T11:00:00.000Z')] });
  assert.equal(score(old), score(fresh));
  assert.equal(score(old, [old], NOW), score(old, [old], NOW + 90 * DAY));
});

test('score: each input alone, a nearer deadline scores higher, no date is neutral', () => {
  const none = score(card('a'));
  const far = score(card('a', { deadline: inDays(40) }));
  const week = score(card('a', { deadline: inDays(6) }));
  const soon = score(card('a', { deadline: inDays(2) }));
  const past = score(card('a', { deadline: inDays(-1) }));
  assert.equal(far, none);
  assert.ok(week > none && soon > week && past >= soon);
  assert.equal(past - none, ASK_TIMING_MAX);
});

test('a park date (waitingOn date) on the card counts as timing', () => {
  const parked = card('a', { workerWait: { kind: 'date', until: inDays(2) } });
  assert.ok(score(parked) > score(card('a')));
});

test('a date on a card waiting on this one counts; the nearest date wins', () => {
  const a = card('a');
  const b = { id: 'b', status: 'todo', dependsOn: ['a'], deadline: inDays(2) };
  const c = { id: 'c', status: 'todo', dependsOn: ['a'], deadline: inDays(12) };
  const base = score(a, [a]);
  const withB = askPriority(a, a.humanQA[0], [a, b], NOW);
  const withBC = askPriority(a, a.humanQA[0], [a, b, c], NOW);
  assert.ok(withB.score - base > 30 - 1);
  assert.equal(withB.timing, withBC.timing);
});

test('score: chain counts every card, the card itself plus every open dependent', () => {
  const a = card('a');
  const chain = [a, { id: 'b', status: 'todo', dependsOn: ['a'] }, { id: 'c', status: 'todo', dependsOn: ['b'] }, { id: 'd', status: 'todo', dependsOn: ['c'] }];
  const one = askPriority(a, a.humanQA[0], [a], NOW);
  const four = askPriority(a, a.humanQA[0], chain, NOW);
  assert.equal(four.blocked, one.blocked * 4);
  assert.equal(four.score - one.score, four.blocked - one.blocked);
  assert.equal(four.dependents, 3);
  const doneTail = chain.map((t) => (t.id === 'd' ? { ...t, status: 'done' } : t));
  assert.equal(askPriority(a, a.humanQA[0], doneTail, NOW).dependents, 2);
});

test('the blocked part is capped so a huge fan-out cannot swamp the other inputs', () => {
  const a = card('a');
  const many = [a, ...Array.from({ length: 30 }, (_, i) => ({ id: `d${i}`, status: 'todo', dependsOn: ['a'] }))];
  const r = askPriority(a, a.humanQA[0], many, NOW);
  assert.equal(r.blocked, 36);
});

test('score: combined, the worked example from the design', () => {
  const open = ask();
  const wwr = card('wwr', { priority: 'medium', humanQA: [open], approveAction: { q: open.q, askedAt: open.askedAt } });
  const deps = [{ id: 'x', status: 'todo', dependsOn: ['wwr'] }, { id: 'y', status: 'todo', dependsOn: ['x'] }];
  assert.equal(askPriority(wwr, open, [wwr, ...deps], NOW).score, 38);
  const hoho = card('hoho', { priority: 'high' });
  assert.equal(score(hoho), 36);
  const dog = card('dog', { priority: 'low' });
  assert.equal(score(dog), 16);
  const due = { id: 'z', status: 'todo', dependsOn: ['dog'], deadline: inDays(2) };
  assert.equal(askPriority(dog, dog.humanQA[0], [dog, due], NOW).score, 10 + 12 + 30);
});

test('breakdown is one line naming date, priority, merge and blocked count', () => {
  const open = ask();
  const c = card('a', { priority: 'high', humanQA: [open], deadline: '2027-01-05T18:00:00.000Z', approveAction: { q: open.q, askedAt: open.askedAt } });
  const dep = { id: 'b', status: 'todo', dependsOn: ['a'] };
  const r = askPriority(c, open, [c, dep], NOW);
  assert.ok(!r.breakdown.includes('\n'));
  assert.match(r.breakdown, /due Jan 5/);
  assert.match(r.breakdown, /high/);
  assert.match(r.breakdown, /merge/);
  assert.match(r.breakdown, /blocks 2/);
  assert.ok(!/due/.test(askPriority(card('a'), ask(), [card('a')], NOW).breakdown));
});

test('sortAsksByPriority: highest first, ties newest askedAt first, undated last, input untouched', () => {
  const t1 = card('t1', { humanQA: [ask('2026-12-01T00:00:00.000Z')] });
  const t2 = card('t2', { humanQA: [ask('2026-12-10T00:00:00.000Z')] });
  const t3 = card('t3', { humanQA: [{ q: 'Q?' }] });
  const hi = card('hi', { priority: 'next', humanQA: [ask('2026-11-01T00:00:00.000Z')] });
  const all = [t1, t3, hi, t2];
  const snap = all.map((c) => c.id);
  const out = sortAsksByPriority(all, all, NOW, (c) => c.humanQA[0]);
  assert.deepEqual(out.map((c) => c.id), ['hi', 't2', 't1', 't3']);
  assert.deepEqual(all.map((c) => c.id), snap);
});

test("New order: matches today's order, sortByDate newest", () => {
  const a = card('a', { humanQA: [ask('2026-12-01T00:00:00.000Z')] });
  const b = card('b', { humanQA: [ask('2026-12-10T00:00:00.000Z')] });
  const out = tasksFilter.sortByDate([a, b], 'newest', (c) => c.humanQA[0].askedAt);
  assert.deepEqual(out.map((c) => c.id), ['b', 'a']);
});

test('sort choice: askSortOrDefault accepts priority, unknown falls back to newest', () => {
  assert.equal(tasksFilter.askSortOrDefault('priority'), 'priority');
  assert.equal(tasksFilter.askSortOrDefault('oldest'), 'oldest');
  assert.equal(tasksFilter.askSortOrDefault('newest'), 'newest');
  assert.equal(tasksFilter.askSortOrDefault('bogus'), 'newest');
  assert.deepEqual([...tasksFilter.ASK_SORTS].sort(), ['newest', 'oldest', 'priority']);
});

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { renderer, transpile } = require('../test-support/open-ask-answer-harness.cjs');

const loadTab = new Function('exports', 'require', 'window', transpile(read('src/renderer/src/components/AskMeTab.tsx')));
function mountTab(saved) {
  const storage = new Map(saved ? [['cth.askMeSort', saved]] : []);
  const window = {
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => { storage.set(k, v); },
      removeItem: (k) => { storage.delete(k); }
    }
  };
  const ui = renderer();
  const exports = {};
  loadTab(exports, (name) => {
    const deps = {
      react: ui.hooks,
      'react/jsx-runtime': ui.jsx,
      'react-i18next': { useTranslation: () => ({ t: (key) => key }) },
      './AskCode': { AskCode: 'AskCode' },
      './PixelBadge': { PixelBadge: 'PixelBadge' },
      '@/store/store': { useStore: () => undefined },
      '@/markdown/MarkdownPreview': { MarkdownPreview: 'MarkdownPreview' },
      './TasksKanban': { openQuestion: () => null, waitsOnHuman: () => false },
      '@shared/askPriority': loadTs('src/shared/askPriority.ts'),
      '@shared/tasksFilter': tasksFilter,
      '@shared/difficulty': { shownDifficulty: () => null },
      '@shared/mergeAsk': { hasMergeAction: () => false },
      '@shared/backlog': { backlogMailBody() {}, backlogPatch() {}, dependentsTree() {} },
      '@shared/cardNickname': { cardNickname: () => '' },
      '@/markdown/mdLinks': { siblingRoots: () => [] },
      '@/i18n/useDirection': { useRtl: () => false },
      './cardFiles': { useCardFiles: () => ({}) },
      './OpenAskAnswer': { OpenAskAnswer: 'OpenAskAnswer' },
      './UnsentReplies': { UnsentReplies: 'UnsentReplies' },
      './CardRelations': { CardRelations: 'CardRelations' }
    };
    assert.ok(name in deps, `unstubbed dependency: ${name}`);
    return deps[name];
  }, window);
  return { exports, ui, storage };
}
function* walk(node) {
  if (Array.isArray(node)) { for (const c of node) yield* walk(c); return; }
  if (node && typeof node === 'object') { yield node; if (node.props) yield* walk(node.props.children); }
}

test('badge: the real AskPriorityBadge renders the score with the breakdown as its hover title', () => {
  const { exports } = mountTab();
  const c = card('a', { priority: 'high', deadline: inDays(3) });
  const prio = askPriority(c, c.humanQA[0], [c], NOW);
  const node = exports.AskPriorityBadge({ prio });
  assert.equal(node.props.children, prio.score);
  assert.ok(prio.score > 0);
  assert.equal(node.props.title, prio.breakdown);
  assert.match(prio.breakdown, /high/);
  assert.match(prio.breakdown, /due/);
});

test('sort control: the real AskSortControl offers every sort and a click reports it', () => {
  const { exports } = mountTab();
  const picked = [];
  const tree = exports.AskSortControl({ sort: 'newest', onChange: (s) => picked.push(s) });
  const chips = [...walk(tree)].filter((n) => n.props && typeof n.props.onClick === 'function' && 'on' in n.props);
  assert.deepEqual(chips.map((n) => n.props.on), tasksFilter.ASK_SORTS.map((s) => s === 'newest'));
  for (const chip of chips) chip.props.onClick();
  assert.deepEqual(picked, tasksFilter.ASK_SORTS);
});

test('useAskSort: choosing a sort writes storage, newest clears it, a remount reads it back', async () => {
  const { exports, ui, storage } = mountTab();
  let [sort, set] = await ui.settle(() => exports.useAskSort());
  assert.equal(sort, 'newest');
  assert.equal(storage.has('cth.askMeSort'), false);
  set('priority');
  [sort, set] = await ui.settle(() => exports.useAskSort());
  assert.equal(sort, 'priority');
  assert.equal(storage.get('cth.askMeSort'), 'priority');
  const reload = mountTab(storage.get('cth.askMeSort'));
  assert.equal((await reload.ui.settle(() => reload.exports.useAskSort()))[0], 'priority');
  set('newest');
  assert.equal(storage.has('cth.askMeSort'), false);
  const junk = mountTab('bogus');
  assert.equal((await junk.ui.settle(() => junk.exports.useAskSort()))[0], 'newest');
});

test('deadline field: a Boss patch stores it, null clears it, garbage and a worker are refused', () => {
  const base = { id: 'a', title: 'T', status: 'blocked', dependsOn: [] };
  const patch = (body, isBoss = true, sender = 'god') => planTaskMessage({ act: 'task-patch', body: { id: 'a', ...body }, sender, isBoss, tasks: [base], now: '2026-12-21T12:00:00Z' });
  const set = patch({ deadline: '2027-01-05T18:00:00Z' });
  assert.equal(set.ok, true, set.reason);
  assert.equal(set.patch.deadline, '2027-01-05T18:00:00Z');
  const cleared = planTaskMessage({ act: 'task-patch', body: { id: 'a', deadline: null }, sender: 'god', isBoss: true, tasks: [{ ...base, deadline: '2027-01-05T18:00:00Z' }], now: '2026-12-21T12:00:00Z' });
  assert.equal(cleared.ok, true, cleared.reason);
  assert.ok('deadline' in cleared.patch && cleared.patch.deadline === undefined);
  for (const bad of ['next Friday', 'Jan 5', '1', '2020', 'Dec 31', '2027-02-30', '2027-13-01', '2027-01-05 soon']) {
    const refused = patch({ deadline: bad });
    assert.equal(refused.ok, false, bad);
    assert.match(refused.reason, /deadline must be an ISO date or null/, bad);
  }
  for (const good of ['2027-01-05', '2027-01-05T18:00', '2027-01-05 18:00:00-06:00']) assert.equal(patch({ deadline: good }).ok, true, good);
  assert.equal(patch({ deadline: '2027-01-05T18:00:00Z' }, false, 'grookey').ok, false, 'a worker cannot set it');
  const created = planTaskMessage({ act: 'task-create', body: { title: 'Ask', project: 'PokeCamp', harm: 'lime-asked', harmEvidence: 'Lime asked for a date on the card', deadline: '2027-01-05T18:00:00Z' }, sender: 'god', isBoss: true, tasks: [], now: '2026-12-21T12:00:00Z' });
  assert.equal(created.ok, true, created.reason);
  assert.equal(created.card.deadline, '2027-01-05T18:00:00Z');
  // The stored deadline is what feeds timing.
  const c = card('a', { deadline: set.patch.deadline });
  assert.ok(score(c, [c], Date.parse('2027-01-04T18:00:00Z')) > score(card('a'), [card('a')], Date.parse('2027-01-04T18:00:00Z')));
});

test('toggle order: New, Oldest and Priority give the three orders', () => {
  const a = card('a', { priority: 'low', humanQA: [ask('2026-12-10T00:00:00.000Z')] });
  const b = card('b', { priority: 'next', humanQA: [ask('2026-12-01T00:00:00.000Z')] });
  const get = (c) => c.humanQA[0];
  const order = (sort) => (sort === 'priority'
    ? sortAsksByPriority([a, b], [a, b], NOW, get)
    : tasksFilter.sortByDate([a, b], sort, (c) => get(c).askedAt)).map((c) => c.id);
  assert.deepEqual(order('newest'), ['a', 'b']);
  assert.deepEqual(order('oldest'), ['b', 'a']);
  assert.deepEqual(order('priority'), ['b', 'a']);
});

test('equal-score fixture: the tie-break puts the newer askedAt first', () => {
  const older = card('older', { humanQA: [ask('2026-12-01T00:00:00.000Z')] });
  const newer = card('newer', { humanQA: [ask('2026-12-15T00:00:00.000Z')] });
  assert.equal(score(older), score(newer));
  const out = sortAsksByPriority([older, newer], [older, newer], NOW, (c) => c.humanQA[0]);
  assert.deepEqual(out.map((c) => c.id), ['newer', 'older']);
});

test('test/ask-priority-658.test.cjs: each input alone, combined, askedAt-only difference scores equal, nearer deadline higher, chain counts every card', () => {
  const a = card('a', { priority: 'low' });
  const chain = [a, { id: 'b', status: 'todo', dependsOn: ['a'] }, { id: 'c', status: 'todo', dependsOn: ['b'] }];
  const aged = { ...a, humanQA: [ask('2020-01-01T00:00:00.000Z')] };
  assert.equal(score(aged, [aged]), score(a, [a]));
  assert.ok(score(a, chain) > score(a, [a]));
  assert.ok(score({ ...a, deadline: inDays(1) }) > score({ ...a, deadline: inDays(5) }));
  assert.ok(score({ ...a, priority: 'next' }, chain) > score(a, [a]));
});
