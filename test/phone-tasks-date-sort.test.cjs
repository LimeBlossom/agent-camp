'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');
const { serveState } = require('../test-support/phone-tasks-serve.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

const SCRIPT = PHONE_PAGE.slice(PHONE_PAGE.indexOf('<script>') + 8, PHONE_PAGE.indexOf('</script>'));
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// --- HiveManager helpers ---

function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-task-dates-'));
  t.after(() => rmTree(home));
  return new HiveManager(() => home);
}

function makeCard(id, extra = {}) {
  return {
    id,
    title: id,
    status: 'todo',
    dependsOn: [],
    priority: 'medium',
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...extra,
  };
}

function getTask(hive, id) {
  return hive.tasks().tasks.find((task) => task.id === id);
}

// --- Phone server helper ---

function phoneServer(tasks) {
  let handler;
  const originalCreate = http.createServer;
  const originalInterfaces = os.networkInterfaces;
  const deps = {
    token: () => 'secret',
    state: () => ({ agents: [{ id: 'charmander-mv1d931e', name: 'Charmander' }] }),
    tasks: () => ({ tasks }),
    patchTask: () => true,
    sendToGod: () => {},
    enqueue: () => false,
    roots: () => [],
  };
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (callback) => {
      handler = callback;
      return { on() {}, listen() {} };
    };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return {
    request(urlPath) {
      return new Promise((resolve, reject) => {
        const req = new EventEmitter();
        Object.assign(req, { url: urlPath, method: 'GET', headers: { authorization: 'Bearer secret' } });
        req.destroy = () => reject(new Error('request destroyed'));
        let status;
        handler(req, {
          writeHead(code) { status = code; },
          end(raw) { try { resolve({ status, body: JSON.parse(raw) }); } catch (e) { reject(e); } },
        });
        req.emit('data', Buffer.from('{}'));
        req.emit('end');
      });
    },
  };
}

// --- PhonePage DOM harness ---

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
    if (this.onclick) this.onclick({ target: this, preventDefault() {} });
  }
}

function text(t) {
  const n = new MockNode('#text');
  n.data = String(t);
  return n;
}

function createPhonePage(state, { initialStorage = {}, taskDetails = {} } = {}) {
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
    fetch: (url) => {
      if (String(url).startsWith('/api/task?id=')) {
        const id = decodeURIComponent(String(url).slice('/api/task?id='.length));
        const task = taskDetails[id];
        return Promise.resolve({
          status: 200,
          json: () => Promise.resolve(task ? { ok: true, task } : { ok: false, error: 'card not found' }),
        });
      }
      return Promise.resolve({
        status: 200,
        json: () => Promise.resolve(serveState(state, url)),
      });
    },
    setInterval() {},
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
    sortButtons: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('tsort-btn')),
    sortBtn: (mode) => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('tsort-btn') && n.dataset.sort === mode)[0] || null,
    sortDirBtn: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('tsort-dir'))[0] || null,
    taskRows: () => byId.main.all((n) => n.tagName === 'DIV' && n.className === 'task'),
    taskTitles: () => byId.main.all((n) => n.tagName === 'DIV' && n.className === 'task').map((row) => {
      const titleNode = row.all((n) => n.className && n.className.includes('task-title'))[0];
      return titleNode ? titleNode.textContent : row.textContent;
    }),
    pagingBars: () => byId.main.all((n) => n.tagName === 'DIV' && n.className === 'tpaging'),
    pageButtons: () => byId.main.all((n) => n.tagName === 'BUTTON' && n.className.includes('tpage-btn')),
  };
}

async function boot(state, opts) {
  const p = createPhonePage(state, opts);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return p;
}

const sampleAgents = [
  { id: 'charmander-mv1d931e', name: 'Charmander', status: 'working' },
];

// =========================================================================
// (a) hive.ts: startedAt on doing, doneAt on done, cleared on reopen
// =========================================================================

test('hive.patchTask sets startedAt on first entry to doing and preserves it on later re-entry', (t) => {
  const hive = floor(t);
  hive.writeTasks([makeCard('c1')]);

  assert.equal(hive.patchTask('c1', { status: 'doing' }), true);
  const started = getTask(hive, 'c1');
  assert.match(started.startedAt || '', ISO_RE, 'startedAt must be an ISO timestamp');
  assert.equal(started.createdAt, '2026-11-01T10:00:00.000Z', 'createdAt stays intact');
  assert.equal(started.updatedAt, '2026-11-01T10:00:00.000Z', 'updatedAt stays intact');
  assert.equal(started.doneAt, undefined, 'doneAt stays unset while doing');

  const firstStartedAt = started.startedAt;

  // Move to blocked, then back to doing — startedAt must NOT be overwritten.
  assert.equal(hive.patchTask('c1', { status: 'blocked' }), true);
  assert.equal(getTask(hive, 'c1').startedAt, firstStartedAt);

  assert.equal(hive.patchTask('c1', { status: 'doing' }), true);
  assert.equal(getTask(hive, 'c1').startedAt, firstStartedAt, 're-entering doing keeps original startedAt');
});

test('hive.patchTask does not fabricate startedAt when patching an already-doing legacy card', (t) => {
  const hive = floor(t);
  hive.writeTasks([makeCard('c-legacy-doing', { status: 'doing' })]);

  assert.equal(hive.patchTask('c-legacy-doing', { notes: 'x' }), true);
  const patched = getTask(hive, 'c-legacy-doing');
  assert.equal(patched.status, 'doing');
  assert.equal(patched.notes, 'x');
  assert.equal(patched.startedAt, undefined, 'already-doing card without startedAt must stay unset on non-transition patch');
});

test('hive.patchTask sets doneAt on entering done, preserves it on done edits, and clears it on reopen', (t) => {
  const hive = floor(t);
  hive.writeTasks([makeCard('c2', { status: 'doing', startedAt: '2026-11-10T12:00:00.000Z' })]);

  assert.equal(hive.patchTask('c2', { status: 'done' }), true);
  const finished = getTask(hive, 'c2');
  assert.match(finished.doneAt || '', ISO_RE, 'doneAt must be set when entering done');
  assert.equal(finished.startedAt, '2026-11-10T12:00:00.000Z', 'startedAt preserved on done');
  assert.equal(finished.createdAt, '2026-11-01T10:00:00.000Z', 'createdAt preserved on done');

  const firstDoneAt = finished.doneAt;

  // Editing an already-done card keeps doneAt intact.
  assert.equal(hive.patchTask('c2', { result: 'merged' }), true);
  assert.equal(getTask(hive, 'c2').doneAt, firstDoneAt, 'patching a done card preserves doneAt');

  // Reopening from done -> todo clears doneAt.
  assert.equal(hive.patchTask('c2', { status: 'todo' }), true);
  const reopened = getTask(hive, 'c2');
  assert.equal(reopened.doneAt, undefined, 'doneAt must be cleared when reopened from done');
  assert.equal(reopened.startedAt, '2026-11-10T12:00:00.000Z', 'startedAt stays preserved on reopen');

  // Re-closing sets a fresh doneAt; reopening directly to doing clears doneAt and sets startedAt if missing.
  hive.writeTasks([makeCard('c3', { status: 'done', doneAt: '2026-11-12T08:00:00.000Z' })]);
  assert.equal(hive.patchTask('c3', { status: 'doing' }), true);
  const reopenedDoing = getTask(hive, 'c3');
  assert.equal(reopenedDoing.doneAt, undefined, 'doneAt cleared when reopened to doing');
  assert.match(reopenedDoing.startedAt || '', ISO_RE, 'startedAt set when entering doing without prior startedAt');
});

// =========================================================================
// (b) phone.ts: board and task detail expose timestamps
// =========================================================================

test('phone /api/state board entries and /api/task detail expose createdAt, startedAt, doneAt, updatedAt', async () => {
  const srv = phoneServer([
    {
      id: 'with-dates',
      title: 'Dated card',
      status: 'done',
      assignee: 'charmander-mv1d931e',
      project: 'PokeCamp',
      createdAt: '2026-11-20T09:00:00.000Z',
      startedAt: '2026-11-21T10:00:00.000Z',
      doneAt: '2026-11-22T15:30:00.000Z',
      updatedAt: '2026-11-22T15:31:00.000Z',
    },
    {
      id: 'legacy-card',
      title: 'Legacy card',
      status: 'todo',
      project: 'PokeCamp',
    },
  ]);

  const stateRes = await srv.request('/api/state');
  assert.equal(stateRes.status, 200);
  const dated = stateRes.body.board.find((t) => t.id === 'with-dates');
  assert.ok(dated);
  assert.equal(dated.createdAt, '2026-11-20T09:00:00.000Z');
  assert.equal(dated.startedAt, '2026-11-21T10:00:00.000Z');
  assert.equal(dated.doneAt, '2026-11-22T15:30:00.000Z');
  assert.equal(dated.updatedAt, '2026-11-22T15:31:00.000Z');

  const legacy = stateRes.body.board.find((t) => t.id === 'legacy-card');
  assert.ok(legacy);
  assert.equal(legacy.createdAt, '');
  assert.equal(legacy.startedAt, '');
  assert.equal(legacy.doneAt, '');
  assert.equal(legacy.updatedAt, '');

  const detailRes = await srv.request('/api/task?id=with-dates');
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.ok, true);
  assert.equal(detailRes.body.task.createdAt, '2026-11-20T09:00:00.000Z');
  assert.equal(detailRes.body.task.startedAt, '2026-11-21T10:00:00.000Z');
  assert.equal(detailRes.body.task.doneAt, '2026-11-22T15:30:00.000Z');
  assert.equal(detailRes.body.task.updatedAt, '2026-11-22T15:31:00.000Z');
});

// =========================================================================
// (c) phonePage.ts: Tasks tab sort modes, fallbacks, asc/desc, paging, stamps
// =========================================================================

test('Tasks tab defaults to Status sort and exposes Status / Start date / Finished date controls', async () => {
  const board = [
    { id: 't-done', title: 'Done Card', status: 'done', project: 'PokeCamp', startedAt: '2026-11-29T10:00:00.000Z', doneAt: '2026-11-30T10:00:00.000Z' },
    { id: 't-todo', title: 'Todo Card', status: 'todo', project: 'PokeCamp', createdAt: '2026-11-28T10:00:00.000Z' },
    { id: 't-doing', title: 'Doing Card', status: 'doing', project: 'PokeCamp', startedAt: '2026-11-25T10:00:00.000Z' },
    { id: 't-blocked', title: 'Blocked Card', status: 'blocked', project: 'PokeCamp', startedAt: '2026-11-26T10:00:00.000Z' },
  ];
  const p = await boot({ live: true, agents: sampleAgents, asks: [], board });
  p.tab('tasks');

  const statusBtn = p.sortBtn('status');
  const startBtn = p.sortBtn('started');
  const finishBtn = p.sortBtn('finished');
  assert.ok(statusBtn, 'Status sort button present');
  assert.ok(startBtn, 'Start date sort button present');
  assert.ok(finishBtn, 'Finished date sort button present');
  assert.ok(statusBtn.className.includes('on'), 'Status sort is active by default');

  // Default Status grouping: doing, blocked, todo, done
  assert.deepEqual(p.taskTitles(), ['Doing Card', 'Blocked Card', 'Todo Card', 'Done Card']);
});

test('Start date sort orders by startedAt || createdAt, puts undated last, toggles asc/desc, and shows Started stamp', async () => {
  const board = [
    { id: 'undated', title: 'Undated Card', status: 'doing', project: 'PokeCamp' },
    { id: 'old-start', title: 'Old Started', status: 'done', project: 'PokeCamp', createdAt: '2026-11-01T00:00:00.000Z', startedAt: '2026-11-05T12:00:00.000Z' },
    { id: 'fallback-created', title: 'Created Fallback', status: 'todo', project: 'PokeCamp', createdAt: '2026-11-15T12:00:00.000Z' },
    { id: 'new-start', title: 'Newest Started', status: 'blocked', project: 'PokeCamp', createdAt: '2026-11-02T00:00:00.000Z', startedAt: '2026-11-25T12:00:00.000Z' },
  ];
  const p = await boot({ live: true, agents: sampleAgents, asks: [], board });
  p.tab('tasks');

  p.sortBtn('started').click();
  assert.equal(p.storage['md-phone-taskSort'], 'started');
  assert.deepEqual(
    p.taskTitles(),
    ['Newest Started', 'Created Fallback', 'Old Started', 'Undated Card'],
    'Start date newest-first uses startedAt || createdAt and places undated last'
  );

  // Dated rows display a Started stamp
  const rows = p.taskRows();
  assert.match(rows[0].textContent, /Started /);
  assert.match(rows[1].textContent, /Started /);

  // Toggle direction to oldest-first (asc) — undated card STILL stays last
  const dirBtn = p.sortDirBtn();
  assert.ok(dirBtn, 'direction toggle button shown in date sort mode');
  dirBtn.click();
  assert.equal(p.storage['md-phone-taskSortDir'], 'asc');
  assert.deepEqual(
    p.taskTitles(),
    ['Old Started', 'Created Fallback', 'Newest Started', 'Undated Card'],
    'Start date oldest-first reverses dated cards while keeping undated last'
  );
});

test('Finished date sort orders by doneAt || updatedAt (for done), puts unfinished last in both desc and asc, and shows Finished stamp', async () => {
  const board = [
    { id: 'doing-recent', title: 'Active Doing', status: 'doing', project: 'PokeCamp', updatedAt: '2026-12-01T12:00:00.000Z' },
    { id: 'done-legacy', title: 'Legacy Done', status: 'done', project: 'PokeCamp', updatedAt: '2026-11-18T09:00:00.000Z' },
    { id: 'done-newest', title: 'Newest Done', status: 'done', project: 'PokeCamp', doneAt: '2026-11-28T16:00:00.000Z', updatedAt: '2026-11-29T00:00:00.000Z' },
    { id: 'done-oldest', title: 'Oldest Done', status: 'done', project: 'PokeCamp', doneAt: '2026-11-10T08:00:00.000Z' },
    { id: 'todo-card', title: 'Unfinished Todo', status: 'todo', project: 'PokeCamp', updatedAt: '2026-12-01T11:00:00.000Z' },
  ];
  const p = await boot({ live: true, agents: sampleAgents, asks: [], board });
  p.tab('tasks');

  p.sortBtn('finished').click();
  assert.equal(p.storage['md-phone-taskSort'], 'finished');
  assert.deepEqual(
    p.taskTitles().slice(0, 3),
    ['Newest Done', 'Legacy Done', 'Oldest Done'],
    'Finished date newest-first sorts done cards by doneAt || updatedAt'
  );
  assert.deepEqual(
    p.taskTitles().slice(3).sort(),
    ['Active Doing', 'Unfinished Todo'],
    'Unfinished cards are placed last on Finished date sort'
  );

  // Finished rows display a Finished stamp
  assert.match(p.taskRows()[0].textContent, /Finished /);
  assert.match(p.taskRows()[1].textContent, /Finished /);

  // Toggle direction to oldest-first (asc) — unfinished cards STILL stay last
  p.sortDirBtn().click();
  assert.deepEqual(
    p.taskTitles().slice(0, 3),
    ['Oldest Done', 'Legacy Done', 'Newest Done'],
    'Finished date oldest-first reverses finished cards'
  );
  assert.deepEqual(
    p.taskTitles().slice(3).sort(),
    ['Active Doing', 'Unfinished Todo'],
    'Unfinished cards remain last in asc Finished date sort'
  );
});

test('changing sort resets taskPage to 1 and localStorage restores saved sort choice', async () => {
  const board = [];
  for (let i = 1; i <= 25; i++) {
    const day = String(i).padStart(2, '0');
    board.push({
      id: `t-${i}`,
      title: `Task ${i}`,
      status: 'doing',
      project: 'PokeCamp',
      startedAt: `2026-11-${day}T12:00:00.000Z`,
    });
  }
  const p = await boot({ live: true, agents: sampleAgents, asks: [], board });
  p.tab('tasks');

  // Navigate to page 2
  p.pageButtons()[1].click();
  assert.match(p.pagingBars()[0].textContent, /Page 2 of 2/);

  // Switch sort -> resets to page 1
  p.sortBtn('started').click();
  assert.match(p.pagingBars()[0].textContent, /Page 1 of 2/, 'changing sort resets taskPage to 1');
  assert.equal(p.taskTitles()[0], 'Task 25');

  // Reload with persisted sort + asc direction
  const p2 = await boot(
    { live: true, agents: sampleAgents, asks: [], board },
    { initialStorage: { 'md-phone-taskSort': 'started', 'md-phone-taskSortDir': 'asc' } }
  );
  p2.tab('tasks');
  assert.ok(p2.sortBtn('started').className.includes('on'), 'restored started sort is active');
  assert.equal(p2.taskTitles()[0], 'Task 1', 'restored asc direction puts oldest first');
});

test('task detail displays Started and Finished timestamps when present', async () => {
  const detail = {
    id: 'detail-1',
    title: 'Detail Card',
    status: 'done',
    project: 'PokeCamp',
    createdAt: '2026-11-20T09:00:00.000Z',
    startedAt: '2026-11-21T10:00:00.000Z',
    doneAt: '2026-11-22T15:30:00.000Z',
    updatedAt: '2026-11-22T15:31:00.000Z',
    dependsOn: [],
    qa: [],
  };
  const p = await boot(
    { live: true, agents: sampleAgents, asks: [], board: [detail] },
    { taskDetails: { 'detail-1': detail } }
  );
  p.tab('tasks');

  // Click the task title link to open detail
  const link = p.taskRows()[0].all((n) => n.className && n.className.includes('task-title'))[0];
  link.click();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const detailText = p.main.textContent;
  assert.match(detailText, /Started /, 'detail view shows Started timestamp');
  assert.match(detailText, /Finished /, 'detail view shows Finished timestamp');
});
