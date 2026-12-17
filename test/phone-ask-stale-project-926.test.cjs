'use strict';

// Card 926: a saved project chip with no asks must not hide every ask on the phone.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');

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

function createPhonePage(state, { initialStorage = {} } = {}) {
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
    location: { hash: '#test-tok', pathname: '/', search: '' },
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
  { id: 'ruling', title: 'Merge queue drained: turn merge-only mode off?', assignee: 'god', project: 'Rulings', q: 'Turn merge-only off?', askedAt: '2026-12-16T01:21:42.763Z' },
];
const state = { live: true, agents: [{ id: 'god', name: 'Boss' }], asks: ASKS, board: [] };

test('a saved project chip with no asks still shows the ask from another project', async () => {
  const p = await boot(state, { initialStorage: { 'md-phone-askProject': 'WWR' } });
  p.tab('ask');
  assert.deepEqual(p.askTitles(), ['Merge queue drained: turn merge-only mode off?']);
});

test('a saved chip that has asks still filters', async () => {
  const two = state.asks.concat({ id: 'w', title: 'WWR Ask', assignee: 'god', project: 'WWR', q: 'W?', askedAt: '2026-12-15T01:00:00.000Z' });
  const p = await boot(Object.assign({}, state, { asks: two }), { initialStorage: { 'md-phone-askProject': 'WWR' } });
  p.tab('ask');
  assert.deepEqual(p.askTitles(), ['WWR Ask']);
});
