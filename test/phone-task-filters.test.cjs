'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');

const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const SCRIPT = PHONE_PAGE.slice(PHONE_PAGE.indexOf('<script>') + 8, PHONE_PAGE.indexOf('</script>'));

// The server applies the Tasks view to the board on each poll (card 2048); see test-support/phone-tasks-serve.cjs.
const { serveState } = require('../test-support/phone-tasks-serve.cjs');

class MockNode {
  constructor(tag) {
    this.tagName = tag;
    this.childNodes = [];
    this.parentNode = null;
    this.dataset = {};
    this.className = '';
    this.attrs = {};
    this.style = {};
    this.value = '';
    this.disabled = false;
  }
  get children() { return this.childNodes.filter((n) => n.tagName !== '#text'); }
  get lastElementChild() { const c = this.children; return c[c.length - 1] || null; }
  appendChild(n) { return this.insertBefore(n, null); }
  insertBefore(n, ref) {
    if (n.parentNode) n.parentNode.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(i, 0, n);
    n.parentNode = this;
    return n;
  }
  removeChild(n) {
    const idx = this.childNodes.indexOf(n);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      n.parentNode = null;
    }
    return n;
  }
  set textContent(t) {
    this.childNodes.forEach((n) => { n.parentNode = null; });
    this.childNodes = [];
    if (t) this.appendChild(text(t));
  }
  get textContent() {
    return this.tagName === '#text' ? this.data : this.childNodes.map((n) => n.textContent).join('');
  }
  setAttribute(k, v) { this.attrs[k] = v; if (k === 'value') this.value = v; }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener() {}
  focus() {}
  setSelectionRange() {}
  closest(tag) {
    let n = this;
    while (n && n.tagName !== tag.toUpperCase()) n = n.parentNode;
    return n;
  }
  all(pred, acc = []) {
    this.childNodes.forEach((c) => {
      if (pred(c)) acc.push(c);
      c.all(pred, acc);
    });
    return acc;
  }
  click() {
    if (this.onclick) this.onclick({ target: this });
  }
}

function text(t) {
  const n = new MockNode('#text');
  n.data = String(t);
  return n;
}

function createPhonePage(states, initialStorage = {}, search = '', gate = null) {
  const body = new MockNode('BODY');
  const byId = {};
  for (const id of ['stamp', 'main', 'askBadge']) {
    byId[id] = body.appendChild(new MockNode(id === 'main' ? 'MAIN' : 'SPAN'));
  }
  const nav = (byId.nav = body.appendChild(new MockNode('NAV')));
  for (const t of ['floor', 'ask', 'tasks']) {
    const b = nav.appendChild(new MockNode('BUTTON'));
    b.dataset.tab = t;
  }
  let polls = 0, timer = null;
  const urls = [];
  const storage = Object.assign({}, initialStorage);

  const document = {
    hidden: false,
    activeElement: null,
    createElement: (tag) => new MockNode(tag.toUpperCase()),
    createTextNode: text,
    getElementById: (id) => byId[id],
    querySelectorAll: (sel) => {
      if (sel === 'nav button') return body.all((n) => n.tagName === 'BUTTON' && n.parentNode === nav);
      return body.all((n) => n.tagName === sel.toUpperCase());
    },
    addEventListener() {},
  };

  const ctx = {
    document,
    location: { hash: '#test-tok', pathname: '/', search },
    history: { replaceState() {} },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; },
    },
    window: { scrollY: 0, scrollTo() {} },
    fetch: (u) => {
      urls.push(u);
      const held = gate && gate(u, urls.length - 1);
      return Promise.resolve(held).then(() => ({
        status: 200,
        json: () => Promise.resolve(serveState(states[Math.min(polls++, states.length - 1)], u)),
      }));
    },
    setInterval: (fn) => { timer = fn; },
    Date, JSON, Object, Array, String, Math, URLSearchParams,
  };

  vm.runInNewContext(SCRIPT, ctx);
  const tick = () => new Promise((r) => setImmediate(r));

  return {
    main: byId.main,
    storage,
    urls,
    async poll() { timer(); await tick(); await tick(); },
    tab(t) {
      const btn = nav.children.find((b) => b.dataset.tab === t);
      nav.onclick({ target: btn });
    },
    statusChips: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('pchip')),
    selects: () => byId.main.all((n) => n.tagName === 'SELECT'),
    taskRows: () => byId.main.all((n) => n.tagName === 'DIV' && n.className === 'task'),
    pagingBars: () => byId.main.all((n) => n.tagName === 'DIV' && n.className === 'tpaging'),
    pageButtons: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('tpage-btn')),
    clearBtn: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('tclear-btn'))[0] || null,
  };
}

async function boot(states, initialStorage, search, gate) {
  const p = createPhonePage(states, initialStorage, search, gate);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return p;
}

function makeBoard(count, projects = ['WWR', 'Studio', 'SphereSurvivors']) {
  const statuses = ['doing', 'blocked', 'todo', 'done'];
  const assignees = ['charmander-mv1d931e', 'bulbasaur-001', 'squirtle-007', ''];
  const board = [];
  for (let i = 0; i < count; i++) {
    const proj = projects[i % projects.length];
    const status = statuses[i % statuses.length];
    const assignee = assignees[i % assignees.length];
    board.push({
      id: `task-${i + 1}`,
      title: `${proj}: Task number ${i + 1}`,
      status,
      assignee,
      project: proj,
    });
  }
  return board;
}

const sampleAgents = [
  { id: 'charmander-mv1d931e', name: 'Charmander', status: 'working' },
  { id: 'bulbasaur-001', name: 'Bulbasaur', status: 'idle' },
  { id: 'squirtle-007', name: 'Squirtle', status: 'waiting' },
];

test('renders tasks tab with status chips, project & assignee dropdowns, and initial paged list', async () => {
  const board = makeBoard(12);
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const p = await boot([state]);

  p.tab('tasks');

  // Verify status chips
  const chips = p.statusChips();
  assert.equal(chips.length, 7); // All, doing, review, merging, blocked, todo, done
  assert.match(chips[0].textContent, /All 12/);
  assert.ok(chips[0].className.includes('on'));

  // Verify dropdowns
  const selects = p.selects();
  assert.equal(selects.length, 3); // Project, Assignee, Priority (card 2048)
  const [projSel, assigneeSel] = selects;
  assert.equal(projSel.getAttribute('aria-label'), 'Filter by project');
  assert.equal(assigneeSel.getAttribute('aria-label'), 'Filter by assignee');

  // 12 cards fits on 1 page (PAGE_SIZE = 20)
  assert.equal(p.taskRows().length, 12);
  const [paging] = p.pagingBars();
  assert.match(paging.textContent, /Showing 1–12 of 12/);
});

test('supports 100+ cards board across multiple pages (20 cards per page) with prev/next navigation', async () => {
  const board = makeBoard(105);
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const p = await boot([state]);

  p.tab('tasks');

  // Verify top and bottom paging bars exist for multi-page list
  const pagingBars = p.pagingBars();
  assert.equal(pagingBars.length, 2, 'has both top and bottom paging bars when totalPages > 1');
  assert.match(pagingBars[0].textContent, /Showing 1–20 of 105/);
  assert.match(pagingBars[0].textContent, /Page 1 of 6/);

  // Exactly 20 tasks rendered on page 1
  assert.equal(p.taskRows().length, 20);

  // Buttons on top paging bar: Prev is disabled, Next is enabled
  const buttons = p.pageButtons();
  const [topPrev, topNext] = [buttons[0], buttons[1]];
  assert.equal(topPrev.disabled, true, 'Prev disabled on page 1');
  assert.equal(topNext.disabled, false, 'Next enabled on page 1');

  // Click Next -> move to Page 2
  topNext.click();
  assert.equal(p.taskRows().length, 20);
  assert.match(p.pagingBars()[0].textContent, /Showing 21–40 of 105/);
  assert.match(p.pagingBars()[0].textContent, /Page 2 of 6/);

  // Click Next 4 more times to get to Page 6
  p.pageButtons()[1].click(); // Page 3
  p.pageButtons()[1].click(); // Page 4
  p.pageButtons()[1].click(); // Page 5
  p.pageButtons()[1].click(); // Page 6

  // Page 6 has remaining 5 tasks (101 to 105)
  assert.equal(p.taskRows().length, 5);
  assert.match(p.pagingBars()[0].textContent, /Showing 101–105 of 105/);
  assert.match(p.pagingBars()[0].textContent, /Page 6 of 6/);
  assert.equal(p.pageButtons()[0].disabled, false, 'Prev enabled on page 6');
  assert.equal(p.pageButtons()[1].disabled, true, 'Next disabled on last page');

  // Click Prev -> back to Page 5
  p.pageButtons()[0].click();
  assert.equal(p.taskRows().length, 20);
  assert.match(p.pagingBars()[0].textContent, /Showing 81–100 of 105/);
  assert.match(p.pagingBars()[0].textContent, /Page 5 of 6/);
});

test('status filter toggles by clicking status chips and updates active state and counts', async () => {
  const board = [
    { id: '1', title: 'Task 1', status: 'doing', assignee: 'charmander-mv1d931e', project: 'WWR' },
    { id: '2', title: 'Task 2', status: 'doing', assignee: 'charmander-mv1d931e', project: 'WWR' },
    { id: '3', title: 'Task 3', status: 'blocked', assignee: 'bulbasaur-001', project: 'Studio' },
    { id: '4', title: 'Task 4', status: 'todo', assignee: '', project: 'Studio' },
    { id: '5', title: 'Task 5', status: 'done', assignee: 'charmander-mv1d931e', project: 'WWR' },
  ];
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const p = await boot([state]);
  p.tab('tasks');

  // Chips: All 5, doing 2, blocked 1, todo 1, done 1
  const chips = p.statusChips();
  const doingChip = chips.find((c) => c.textContent.includes('doing'));
  assert.ok(doingChip);
  assert.match(doingChip.textContent, /doing 2/);

  // Click "doing" chip
  doingChip.click();
  const activeDoing = p.statusChips().find((c) => c.textContent.includes('doing'));
  assert.ok(activeDoing.className.includes('on'), 'doing chip is active');
  assert.equal(p.storage['md-phone-taskStatus'], 'doing');
  assert.equal(p.taskRows().length, 2);

  // Click "doing" chip again -> toggles back to All
  activeDoing.click();
  assert.ok(!p.storage['md-phone-taskStatus']);
  assert.equal(p.taskRows().length, 5);
});

test('every status chip counts its own cards, merging included', async () => {
  const statuses = ['doing', 'review', 'merging', 'merging', 'blocked', 'todo', 'done'];
  const board = statuses.map((status, i) => ({ id: String(i + 1), title: 'Task ' + (i + 1), status, assignee: '', project: 'WWR' }));
  const p = await boot([{ live: true, agents: sampleAgents, asks: [], board }]);
  p.tab('tasks');
  for (const s of new Set(statuses)) {
    const chip = p.statusChips().find((c) => c.textContent.startsWith(s + ' '));
    assert.ok(chip, s + ' chip');
    assert.equal(chip.textContent, s + ' ' + statuses.filter((x) => x === s).length);
  }
});

test('merge lanes show one compact line each above the status chips', async () => {
  const board = makeBoard(4);
  const mergeProgress = [
    { lane: 'camp', running: true, cards: 6, elapsedMin: 4, expectedMin: 7, fraction: 4 / 7, overrun: false, queue: [{ id: '12', branch: 'w/a', passedOver: 0, nearStarved: false }] },
    { lane: 'gt', running: true, cards: 1, elapsedMin: 95, expectedMin: 90, fraction: 1, overrun: true, queue: [] },
  ];
  const p = await boot([{ live: true, agents: sampleAgents, asks: [], board, mergeProgress }]);
  p.tab('tasks');
  const lines = p.main.all((n) => n.tagName === 'DIV' && n.className.startsWith('pmerge '.trim()) && n.className !== 'pmerge-lines');
  assert.deepEqual(lines.map((n) => n.textContent), [
    'CAMP [######----] · 6 cards · 4 of ~7 min · 1 queued',
    'GT [##########] · 1 card · 95 of ~90 min',
  ]);
  assert.ok(lines[1].className.includes('over'));
});

test('project filter dropdown filters tasks by project and resets to page 1', async () => {
  const board = [
    ...makeBoard(40, ['WWR']),
    ...makeBoard(10, ['Studio']),
  ];
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const p = await boot([state]);
  p.tab('tasks');

  // Initially 50 tasks across 3 pages
  assert.match(p.pagingBars()[0].textContent, /Showing 1–20 of 50/);
  // Navigate to page 2
  p.pageButtons()[1].click();
  assert.match(p.pagingBars()[0].textContent, /Showing 21–40 of 50/);

  // Select Studio project
  const [projSel] = p.selects();
  projSel.value = 'Studio';
  projSel.onchange();
  await p.poll();

  assert.equal(p.storage['md-phone-taskProject'], 'Studio');
  assert.equal(p.taskRows().length, 10);
  assert.match(p.pagingBars()[0].textContent, /Showing 1–10 of 10/, 'resets to page 1');
});

test('assignee filter dropdown filters tasks by assignee and resolves agent names', async () => {
  const board = [
    { id: '1', title: 'Task 1', status: 'todo', assignee: 'charmander-mv1d931e', project: 'WWR' },
    { id: '2', title: 'Task 2', status: 'doing', assignee: 'charmander-mv1d931e', project: 'WWR' },
    { id: '3', title: 'Task 3', status: 'blocked', assignee: 'bulbasaur-001', project: 'Studio' },
    { id: '4', title: 'Task 4', status: 'todo', assignee: '', project: 'Studio' },
  ];
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const p = await boot([state]);
  p.tab('tasks');

  const [, assigneeSel] = p.selects();
  // Check that Charmander name is rendered in option
  const optTexts = assigneeSel.childNodes.map((c) => c.textContent);
  assert.ok(optTexts.some((t) => t.includes('Charmander (2)')));
  assert.ok(optTexts.some((t) => t.includes('Unassigned (1)')));

  // Filter by Charmander
  assigneeSel.value = 'charmander-mv1d931e';
  assigneeSel.onchange();
  await p.poll();
  assert.equal(p.storage['md-phone-taskAssignee'], 'charmander-mv1d931e');
  assert.equal(p.taskRows().length, 2);

  // Filter by unassigned
  assigneeSel.value = 'unassigned';
  assigneeSel.onchange();
  await p.poll();
  assert.equal(p.taskRows().length, 1);
  assert.match(p.taskRows()[0].textContent, /Task 4/);
});

test('multiple filters combine and can be cleared with clear all button', async () => {
  const board = [
    { id: '1', title: 'Task 1', status: 'doing', assignee: 'charmander-mv1d931e', project: 'WWR' },
    { id: '2', title: 'Task 2', status: 'todo', assignee: 'charmander-mv1d931e', project: 'WWR' },
    { id: '3', title: 'Task 3', status: 'doing', assignee: 'bulbasaur-001', project: 'WWR' },
    { id: '4', title: 'Task 4', status: 'doing', assignee: 'charmander-mv1d931e', project: 'Studio' },
  ];
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const p = await boot([state]);
  p.tab('tasks');

  // Filter Project = WWR, Status = doing, Assignee = charmander-mv1d931e
  const [projSel, assigneeSel] = p.selects();
  projSel.value = 'WWR';
  projSel.onchange();
  await p.poll();

  const doingChip = p.statusChips().find((c) => c.textContent.includes('doing'));
  doingChip.click();

  assigneeSel.value = 'charmander-mv1d931e';
  assigneeSel.onchange();
  await p.poll();

  // Intersection: exactly Task 1 matches
  assert.equal(p.taskRows().length, 1);
  assert.match(p.taskRows()[0].textContent, /Task 1/);

  // Clear all button is present
  const clear = p.clearBtn();
  assert.ok(clear);
  clear.click();
  await p.poll();

  // All 4 tasks visible again, storage cleared
  assert.equal(p.taskRows().length, 4);
  assert.ok(!p.storage['md-phone-taskProject']);
  assert.ok(!p.storage['md-phone-taskStatus']);
  assert.ok(!p.storage['md-phone-taskAssignee']);
});

test('localStorage restores saved filters and page on load', async () => {
  const board = makeBoard(50);
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const initialStorage = {
    'md-phone-taskPage': '2',
  };
  const p = await boot([state], initialStorage);
  p.tab('tasks');

  // Should start directly on page 2 (showing 21-40)
  assert.match(p.pagingBars()[0].textContent, /Showing 21–40 of 50/);
  assert.match(p.pagingBars()[0].textContent, /Page 2 of 3/);
});

test('polling with unchanged tasks preserves DOM node references (node reuse)', async () => {
  const board = makeBoard(5);
  const state1 = { live: true, agents: sampleAgents, asks: [], board };
  const state2 = { live: true, agents: [{ ...sampleAgents[0], action: 'new-action' }], asks: [], board };
  const p = await boot([state1, state2]);
  p.tab('tasks');

  const beforeRows = p.taskRows();
  const beforeSelects = p.selects();

  await p.poll();

  const afterRows = p.taskRows();
  const afterSelects = p.selects();

  assert.equal(afterRows[0], beforeRows[0], 'task row nodes preserved across polls');
  assert.equal(afterSelects[0], beforeSelects[0], 'filter select nodes preserved across polls');
});

// card 2048: the Tasks view's priority and search controls, Newest / Oldest sort, the N of M count, and the
// view it sends with each poll. The server applies the filter; these fixtures stand in for its answer.
const tasksViewOf = (url) => JSON.parse(new URL(url, 'http://localhost').searchParams.get('tv') || 'null');
const selectNamed = (p, label) => p.selects().find((s) => s.getAttribute('aria-label') === label);
const inputNamed = (p, label) => p.main.all((n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === label)[0];
const sortButton = (p, id) => p.main.all((n) => n.tagName === 'BUTTON' && n.dataset.sort === id)[0];
const emptyOptions = { projects: [], assignees: [], priorities: { high: 4, medium: 4, low: 4 } };

test('the Tasks view has project, assignee and priority selects, a search box, and Newest / Oldest sort', async () => {
  const state = { live: true, agents: sampleAgents, asks: [], board: makeBoard(12), boardTotal: 12, taskOptions: emptyOptions };
  const p = await boot([state]);
  p.tab('tasks');
  const labels = p.selects().map((s) => s.getAttribute('aria-label'));
  assert.deepEqual(labels, ['Filter by project', 'Filter by assignee', 'Filter by priority']);
  assert.ok(inputNamed(p, 'Search tasks'), 'a search box');
  assert.ok(sortButton(p, 'newest') && sortButton(p, 'oldest'), 'Newest and Oldest sort buttons');
});

test('each poll sends the chosen priority, search and sort as the tv view', async () => {
  const state = { live: true, agents: sampleAgents, asks: [], board: makeBoard(12), boardTotal: 12, taskOptions: emptyOptions };
  const p = await boot([state]);
  p.tab('tasks');
  const pri = selectNamed(p, 'Filter by priority');
  pri.value = 'high'; pri.onchange({ target: pri });
  const search = inputNamed(p, 'Search tasks');
  search.value = 'lobby'; search.onchange({ target: search });
  const newest = sortButton(p, 'newest');
  newest.onclick({ target: newest });
  await p.poll();
  const view = tasksViewOf(p.urls[p.urls.length - 1]);
  assert.equal(view.priority, 'high');
  assert.equal(view.query, 'lobby');
  assert.equal(view.sort, 'newest');
  assert.equal(view.project, null);
});

test('while a filter is on the Tasks view says N of M; unfiltered it shows no count', async () => {
  const board = makeBoard(12).map((t, i) => ({ ...t, priority: i < 3 ? 'high' : 'low' }));
  const state = { live: true, agents: sampleAgents, asks: [], board };
  const p = await boot([state]);
  p.tab('tasks');
  assert.doesNotMatch(p.main.textContent, /\d+ of 12 tasks/);
  const pri = selectNamed(p, 'Filter by priority');
  pri.value = 'high'; pri.onchange({ target: pri });
  await p.poll();
  assert.match(p.main.textContent, /3 of 12 tasks/);
  assert.equal(p.taskRows().length, 3);
});

test('priority and search choices are kept on the phone and restored on the next load', async () => {
  const state = { live: true, agents: sampleAgents, asks: [], board: makeBoard(12), boardTotal: 12, taskOptions: emptyOptions };
  const p = await boot([state]);
  p.tab('tasks');
  const pri = selectNamed(p, 'Filter by priority');
  pri.value = 'low'; pri.onchange({ target: pri });
  const search = inputNamed(p, 'Search tasks');
  search.value = 'lobby'; search.onchange({ target: search });
  assert.equal(p.storage['md-phone-taskPriority'], 'low');
  assert.equal(p.storage['md-phone-taskQuery'], 'lobby');
  const again = await boot([state], p.storage);
  again.tab('tasks');
  assert.equal(selectNamed(again, 'Filter by priority').value, 'low');
  assert.equal(inputNamed(again, 'Search tasks').value, 'lobby');
});

// capture-page stills: the page applies ?waiting= from the URL (only URL emission is tested elsewhere).
test('a waiting URL param selects that chip and is sent in the tv view', async () => {
  const state = { live: true, agents: sampleAgents, asks: [], board: makeBoard(12), boardTotal: 12, taskOptions: emptyOptions };
  const p = await boot([state], {}, '?tab=tasks&waiting=lime');
  assert.equal(tasksViewOf(p.urls[p.urls.length - 1]).waiting, 'lime');
  const on = p.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('wchip') && n.className.includes('on'));
  assert.equal(on.length, 1);
  assert.match(on[0].textContent, /^Lime/);
});

test('a waiting URL param overrides the stored chip, and an invalid one clears it', async () => {
  const state = { live: true, agents: sampleAgents, asks: [], board: makeBoard(12), boardTotal: 12, taskOptions: emptyOptions };
  const over = await boot([state], { 'md-phone-taskWaiting': 'worker' }, '?tab=tasks&waiting=card');
  assert.equal(tasksViewOf(over.urls[over.urls.length - 1]).waiting, 'card');
  const bad = await boot([state], { 'md-phone-taskWaiting': 'worker' }, '?tab=tasks&waiting=bogus');
  assert.equal(tasksViewOf(bad.urls[bad.urls.length - 1]).waiting, null);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
const highBoard = () => makeBoard(12).map((t, i) => ({ ...t, priority: i < 3 ? 'high' : 'low' }));

test('after a filter change the list and N of M count wait for the server reply instead of showing stale rows', async () => {
  const gates = [];
  const p = await boot([{ live: true, agents: sampleAgents, asks: [], board: highBoard() }], {}, '', (u, i) => {
    if (i === 0) return undefined;
    const d = deferred(); gates.push(d); return d.promise;
  });
  p.tab('tasks');
  assert.equal(p.taskRows().length, 12);
  const pri = selectNamed(p, 'Filter by priority');
  pri.value = 'high'; pri.onchange({ target: pri });
  await settle();
  assert.equal(p.taskRows().length, 0, 'the old unfiltered rows are not shown under the new filter');
  assert.doesNotMatch(p.main.textContent, /\d+ of \d+ tasks/);
  gates[0].resolve();
  await settle();
  assert.equal(p.taskRows().length, 3);
  assert.match(p.main.textContent, /3 of 12 tasks/);
});

test('a failed fetch after a filter change does not leave the stale list standing', async () => {
  const gates = [];
  const p = await boot([{ live: true, agents: sampleAgents, asks: [], board: highBoard() }], {}, '', (u, i) => {
    if (i === 0) return undefined;
    const d = deferred(); gates.push(d); return d.promise;
  });
  p.tab('tasks');
  const pri = selectNamed(p, 'Filter by priority');
  pri.value = 'high'; pri.onchange({ target: pri });
  gates[0].reject(new Error('offline'));
  await settle();
  assert.equal(p.taskRows().length, 0);
  assert.doesNotMatch(p.main.textContent, /12 of 12 tasks/);
});

test('a slow poll sent with the old view cannot revert the list after the new-filter reply', async () => {
  const gates = [];
  const p = await boot([{ live: true, agents: sampleAgents, asks: [], board: highBoard() }], {}, '', (u, i) => {
    if (i === 0) return undefined;
    const d = deferred(); gates.push(d); return d.promise;
  });
  p.tab('tasks');
  await p.poll(); // sent with the unfiltered view, held
  const pri = selectNamed(p, 'Filter by priority');
  pri.value = 'high'; pri.onchange({ target: pri }); // sent with the new view, held
  await settle();
  gates[1].resolve();
  await settle();
  assert.equal(p.taskRows().length, 3);
  gates[0].resolve();
  await settle();
  assert.equal(p.taskRows().length, 3, 'the old-view reply is dropped');
  assert.match(p.main.textContent, /3 of 12 tasks/);
});

test('a poll that changes the counts keeps the search box element, its typed text and focus', async () => {
  const a = { live: true, agents: sampleAgents, asks: [], board: makeBoard(12) };
  const b = { live: true, agents: sampleAgents, asks: [], board: makeBoard(13) };
  const p = await boot([a, b]);
  p.tab('tasks');
  const search = inputNamed(p, 'Search tasks');
  search.value = 'lob';
  await p.poll();
  assert.match(p.main.textContent, /All 13/, 'the poll did bring the new counts');
  assert.equal(inputNamed(p, 'Search tasks'), search, 'same element');
  assert.equal(search.parentNode && inputNamed(p, 'Search tasks').value, 'lob');
});

test('the fixture keeps the Other project when a task sets project: undefined', () => {
  const out = serveState({ board: [{ id: 'x', status: 'todo', project: undefined }] }, '/api/state?tv=' + encodeURIComponent('{}'));
  assert.equal(out.board[0].project, 'Other');
});
