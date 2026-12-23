'use strict';

// card 2148: phone ASK ME sort (newest first by default, plus oldest first),
// sharing the comparator and labels with the desktop Tasks panel (src/shared/tasksFilter.ts).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');

const tasksFilter = loadTs('src/shared/tasksFilter.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

const SCRIPT = PHONE_PAGE.slice(PHONE_PAGE.indexOf('<script>') + 8, PHONE_PAGE.indexOf('</script>'));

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
    if (this.onclick) this.onclick({ target: this, preventDefault() {} });
  }
}

function text(t) {
  const n = new MockNode('#text');
  n.data = String(t);
  return n;
}

function createPhonePage(state, { initialStorage = {}, search = '' } = {}) {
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
    fetch: () => Promise.resolve({ status: 200, json: () => Promise.resolve(state) }),
    setInterval: () => {},
    Date, JSON, Object, Array, String, Math, encodeURIComponent,
  };

  vm.runInNewContext(SCRIPT, ctx);

  return {
    main: byId.main,
    storage,
    tab(t) {
      const btn = nav.children.find((b) => b.dataset.tab === t);
      nav.onclick({ target: btn });
    },
    askSortBtns: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('asort-btn')),
    askSortBtn: (mode) => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('asort-btn') && n.dataset.sort === mode)[0] || null,
    projectChip: (label) => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('pchip') && n.textContent.startsWith(label + ' '))[0] || null,
    askTitles: () => byId.main.all((n) => n.tagName === 'DIV' && n.className === 'card').map((card) => {
      const titleNode = card.all((n) => n.className && n.className.includes('name'))[0];
      return titleNode ? titleNode.textContent : card.textContent;
    }),
  };
}

async function boot(state, opts) {
  const p = createPhonePage(state, opts);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return p;
}

const ASKS = [
  { id: 'a-mid', title: 'Middle Ask', assignee: 'w1', project: 'PokeCamp', q: 'Middle?', askedAt: '2026-12-05T12:00:00.000Z' },
  { id: 'a-old', title: 'Oldest Ask', assignee: 'w1', project: 'PokeCamp', q: 'Oldest?', askedAt: '2026-12-03T08:00:00.000Z' },
  { id: 'a-bad', title: 'Undated Ask', assignee: 'w1', project: 'WWR', q: 'Undated?', askedAt: undefined },
  { id: 'a-new', title: 'Newest Ask', assignee: 'w2', project: 'WWR', q: 'Newest?', askedAt: '2026-12-07T02:00:00.000Z' },
];

const baseState = (asks = ASKS) => ({
  live: true,
  agents: [{ id: 'w1', name: 'Charmander' }, { id: 'w2', name: 'Squirtle' }],
  asks,
  board: [],
});

test('tasksFilter exports shared DATE_SORTS, SORT_LABELS matching en.json, and compareByDate', () => {
  const { DATE_SORTS, SORT_LABELS, compareByDate, sortByDate } = tasksFilter;
  assert.deepEqual(DATE_SORTS, ['newest', 'oldest']);
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/i18n/locales/en.json'), 'utf8'));
  assert.equal(SORT_LABELS.default, en.kanban.sortDefault);
  assert.equal(SORT_LABELS.newest, en.kanban.sortNewest);
  assert.equal(SORT_LABELS.oldest, en.kanban.sortOldest);

  assert.equal(typeof compareByDate, 'function');
  assert.equal(typeof sortByDate, 'function');

  const items = [
    { id: 'mid', t: '2026-12-05T12:00:00.000Z' },
    { id: 'bad', t: 'not-a-date' },
    { id: 'old', t: '2026-12-03T08:00:00.000Z' },
    { id: 'new', t: '2026-12-07T02:00:00.000Z' },
  ];
  assert.deepEqual(sortByDate(items, 'newest', (x) => x.t).map((x) => x.id), ['new', 'mid', 'old', 'bad']);
  assert.deepEqual(sortByDate(items, 'oldest', (x) => x.t).map((x) => x.id), ['old', 'mid', 'new', 'bad']);
  assert.deepEqual(sortByDate(items, 'default', (x) => x.t).map((x) => x.id), ['mid', 'bad', 'old', 'new']);
});

test('phone ASK ME defaults to newest first and renders shared sort chips', async () => {
  const p = await boot(baseState());
  p.tab('ask');

  const newBtn = p.askSortBtn('newest');
  const oldBtn = p.askSortBtn('oldest');
  assert.ok(newBtn, 'Newest first button present');
  assert.ok(oldBtn, 'Oldest first button present');
  assert.equal(newBtn.textContent, tasksFilter.SORT_LABELS.newest);
  assert.equal(oldBtn.textContent, tasksFilter.SORT_LABELS.oldest);
  assert.ok(newBtn.className.includes('on'), 'Newest first is active by default');
  assert.ok(!oldBtn.className.includes('on'), 'Oldest first is inactive by default');

  assert.deepEqual(
    p.askTitles(),
    ['Newest Ask', 'Middle Ask', 'Oldest Ask', 'Undated Ask'],
    'default newest-first order puts newest askedAt first and undated last'
  );
});

test('clicking Oldest first reorders asks oldest-first (undated still last) and persists across reload', async () => {
  const p = await boot(baseState());
  p.tab('ask');

  p.askSortBtn('oldest').click();
  assert.equal(p.storage['md-phone-askSort'], 'oldest');
  assert.ok(p.askSortBtn('oldest').className.includes('on'));
  assert.ok(!p.askSortBtn('newest').className.includes('on'));
  assert.deepEqual(
    p.askTitles(),
    ['Oldest Ask', 'Middle Ask', 'Newest Ask', 'Undated Ask'],
    'oldest-first order puts oldest askedAt first and undated last'
  );

  // Reload with persisted 'oldest'
  const p2 = await boot(baseState(), { initialStorage: { 'md-phone-askSort': 'oldest' } });
  p2.tab('ask');
  assert.ok(p2.askSortBtn('oldest').className.includes('on'), 'restored oldest sort is active');
  assert.deepEqual(
    p2.askTitles(),
    ['Oldest Ask', 'Middle Ask', 'Newest Ask', 'Undated Ask'],
    'reloaded page preserves oldest-first order'
  );

  // Switch back to newest
  p2.askSortBtn('newest').click();
  assert.equal(p2.storage['md-phone-askSort'], undefined, 'default newest clears stored override');
  assert.deepEqual(p2.askTitles(), ['Newest Ask', 'Middle Ask', 'Oldest Ask', 'Undated Ask']);
});

test('invalid stored askSort falls back to newest and project filter combines with sort', async () => {
  const p = await boot(baseState(), { initialStorage: { 'md-phone-askSort': 'bogus' } });
  p.tab('ask');
  assert.ok(p.askSortBtn('newest').className.includes('on'));
  assert.deepEqual(p.askTitles(), ['Newest Ask', 'Middle Ask', 'Oldest Ask', 'Undated Ask']);

  p.askSortBtn('oldest').click();
  p.projectChip('PokeCamp').click();
  assert.deepEqual(p.askTitles(), ['Oldest Ask', 'Middle Ask'], 'project filter keeps active oldest-first sort');
});

test('desktop-only priority sort is ignored: ?askSort=priority and a stored priority both stay newest-first', async () => {
  const p = await boot(baseState(), { search: '?askSort=priority' });
  p.tab('ask');
  assert.equal(p.storage['md-phone-askSort'], undefined, 'priority is not stored');
  assert.ok(p.askSortBtn('newest').className.includes('on'));
  assert.ok(!p.askSortBtn('oldest').className.includes('on'));
  assert.deepEqual(p.askTitles(), ['Newest Ask', 'Middle Ask', 'Oldest Ask', 'Undated Ask']);

  const p2 = await boot(baseState(), { initialStorage: { 'md-phone-askSort': 'priority' } });
  p2.tab('ask');
  assert.ok(p2.askSortBtn('newest').className.includes('on'));
  assert.deepEqual(p2.askTitles(), ['Newest Ask', 'Middle Ask', 'Oldest Ask', 'Undated Ask']);
});
