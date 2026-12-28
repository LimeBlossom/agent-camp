'use strict';

// A DOM mock that runs the real phone page script (phonePage.ts) against a given /api/state reply. Shared by the phone page tests.
const vm = require('node:vm');
const loadTs = require('./load-ts.cjs');

const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const SCRIPT = PHONE_PAGE.slice(PHONE_PAGE.indexOf('<script>') + 8, PHONE_PAGE.indexOf('</script>'));
const { serveState } = require('./phone-tasks-serve.cjs');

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
  const posts = [];
  const storage = Object.assign({}, initialStorage);

  const document = {
    hidden: false,
    activeElement: null,
    createElement: (tag) => {
      const n = new MockNode(tag.toUpperCase());
      n.blur = () => { if (document.activeElement === n) document.activeElement = null; };
      return n;
    },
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
    fetch: (u, opts) => {
      urls.push(u);
      if (opts && opts.method === 'POST') posts.push({ url: u, body: JSON.parse(opts.body) });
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
    document,
    async settle() { for (let n = 0; n < 4; n++) await tick(); },
    storage,
    urls,
    posts,
    async poll() { timer(); await tick(); await tick(); },
    tab(t) {
      const btn = nav.children.find((b) => b.dataset.tab === t);
      nav.onclick({ target: btn });
    },
    statusChips: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('pchip')),
    selects: () => byId.main.all((n) => n.tagName === 'SELECT' && n.className === 'tselect'), // the task filters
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

module.exports = { createPhonePage, boot, MockNode };
