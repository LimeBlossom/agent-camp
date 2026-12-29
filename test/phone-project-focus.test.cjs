'use strict';
// Card camp-phone-set-focus: the project focus on the phone page, through the same read and write path as the desktop
// title bar, and "not read yet" shown apart from "No focus" on both.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { boot: bootPage } = require('../test-support/phone-page-mock.cjs');

// mainPool.ts holds the one write path; it loads with electron stubbed.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-phone-focus-user-'));
const noop = new Proxy(function () {}, { get: () => noop, apply: () => undefined });
const load = Module._load;
Module._load = function (req, ...rest) {
  if (req !== 'electron') return load.call(this, req, ...rest);
  return new Proxy({}, { get: (_t, k) => (k === 'app' ? { getPath: () => userData, isPackaged: false } : noop) });
};
const pool = loadTs('src/main/mainPool.ts');
const mainBoot = loadTs('src/main/mainBoot.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');
const { readProjectFocus, projectFocusState, PROJECT_FOCUS_FILE } = loadTs('src/main/projectFocus.ts');
test.after(() => rmTree(userData));

const PROJECTS = ['WWR', 'PokeCamp'];

/** A test hive that mainPool reads and writes; `root` is null until `ready`. */
function hive(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-phone-focus-')));
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify(PROJECTS.map((name) => ({ name, repo: null }))));
  const h = { root, ready: true, log: [] };
  const saved = mainBoot.hive;
  mainBoot.hive = { root: () => (h.ready ? root : null), appendLog: (row) => { h.log.push(row); }, onPoolLedgerChange() {} };
  t.after(() => { mainBoot.hive = saved; rmTree(root); });
  return h;
}

const saved = (h) => JSON.parse(fs.readFileSync(path.join(h.root, PROJECT_FOCUS_FILE), 'utf8'));

function phone() {
  let handler;
  const oc = http.createServer, oi = os.networkInterfaces;
  const deps = { token: () => 'secret', state: () => ({ agents: [] }), tasks: () => ({ tasks: [] }), patchTask: () => true, sendToGod() {}, enqueue: () => false, roots: () => [],
    projectFocus: pool.projectFocusNow, setProjectFocus: pool.setProjectFocusByLime };
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally { http.createServer = oc; os.networkInterfaces = oi; }
  return (url, body, token = 'secret') => new Promise((resolve, reject) => {
    const req = new EventEmitter();
    Object.assign(req, { url, method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + token } });
    req.destroy = () => reject(new Error('destroyed'));
    let status;
    handler(req, { writeHead(c) { status = c; }, end(raw) { try { resolve({ status, body: JSON.parse(raw) }); } catch (e) { reject(e); } } });
    req.emit('data', Buffer.from(JSON.stringify(body ?? {})));
    req.emit('end');
  });
}

test('POST /api/project-focus sets the focus as lime, /api/state reports it, and null clears it', async (t) => {
  const h = hive(t), req = phone();
  assert.deepEqual((await req('/api/state')).body.projectFocus, { focus: null, projects: PROJECTS });
  assert.equal((await req('/api/project-focus', { project: 'PokeCamp' })).status, 200);
  assert.equal(saved(h).project, 'PokeCamp');
  assert.equal(saved(h).setBy, 'lime');
  assert.equal((await req('/api/state')).body.projectFocus.focus, 'PokeCamp');
  assert.equal((await req('/api/project-focus', { project: null })).status, 200);
  assert.equal(readProjectFocus(h.root), null);
  assert.deepEqual(h.log.filter((r) => r.kind === 'project-focus').map((r) => [r.previous, r.project]), [[null, 'PokeCamp'], ['PokeCamp', null]]);
});

test('POST /api/project-focus refuses an unknown project, a body without one, and a missing token', async (t) => {
  const h = hive(t), req = phone();
  pool.setProjectFocusByLime('WWR');
  const unknown = await req('/api/project-focus', { project: 'Nope' });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /Unknown project "Nope"; valid projects: WWR, PokeCamp/);
  assert.equal((await req('/api/project-focus', {})).status, 400);
  assert.equal((await req('/api/project-focus', { project: null }, 'bad')).status, 401);
  assert.equal(readProjectFocus(h.root), 'WWR');
});

test('a focus that cannot be written is reported, not thrown', async (t) => {
  const h = hive(t), req = phone();
  fs.mkdirSync(path.join(h.root, PROJECT_FOCUS_FILE));
  const r = await req('/api/project-focus', { project: 'WWR' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Focus not saved/);
});

test('the focus is not read until the hive root is known: null, never "no focus"', (t) => {
  const h = hive(t);
  pool.setProjectFocusByLime('PokeCamp');
  h.ready = false;
  assert.equal(pool.projectFocusNow(), null);
  h.ready = true;
  assert.equal(pool.projectFocusNow().focus, 'PokeCamp');
});

test('a saved focus the project list lacks is still listed, so no select falls back to "No focus"', (t) => {
  const h = hive(t);
  fs.writeFileSync(path.join(h.root, PROJECT_FOCUS_FILE), JSON.stringify({ project: 'Retired' }));
  assert.deepEqual(projectFocusState(h.root, () => PROJECTS), { focus: 'Retired', projects: [...PROJECTS, 'Retired'] });
});

test('a saved focus survives a restart and the pool plans with it on its first pass', async (t) => {
  // What an earlier run left on disk. This process has set nothing, as after a restart.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-phone-focus-restart-'));
  t.after(() => rmTree(home));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hiveNow = new HiveManager(() => home);
  await hiveNow.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hiveNow.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  const root = hiveNow.root();
  fs.writeFileSync(path.join(root, PROJECT_FOCUS_FILE), JSON.stringify({ project: 'WWR', setBy: 'lime' }));
  const card = (id, project, createdAt) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt, project, assignment: 'pool', kind: 'code' });
  hiveNow.writeTasks([card('old', 'PokeCamp', '2026-12-01T10:00:00Z'), card('new', 'WWR', '2026-12-07T10:00:00Z')]);
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ harnessHome: home, poolAssignment: { workers: { w1: { kinds: ['code'], projects: ['WWR', 'PokeCamp'] } } } }));
  const registry = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'));
  registry.agents.w1.dormant = true;
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify(registry));

  // The app's services the pass asks about one idle worker, none of which holds it.
  const stub = (file, values) => {
    const mod = loadTs(file), before = Object.fromEntries(Object.keys(values).map((k) => [k, mod[k]]));
    Object.assign(mod, values);
    t.after(() => Object.assign(mod, before));
  };
  const none = { active: () => [] };
  stub('src/main/mainBoot.ts', { hive: hiveNow, spawns: none, toolCalls: none, ptyManager: { list: () => [] }, control: { snapshot: () => ({}) },
    breaker: { levelFor: () => 'healthy' }, turnsHeld: () => false, todoNudger: { holdMail: () => false }, restartPending: { state: () => null },
    roster: { read: () => ({ agents: [], restorable: [{ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' }] }) } });
  stub('src/main/mainStall.ts', { closingTime: { isActive: () => false, wakeMode: () => 'normal' } });
  stub('src/main/mainEngine.ts', { limitHeld: () => false });
  stub('src/main/mainBeats.ts', { crashTracker: { held: () => false } });
  stub('src/main/mainSpawn.ts', { jailRefusals: { held: () => false } });
  stub('src/main/mainIpc.ts', { forCardOf: () => undefined });
  stub('src/main/mainPool.ts', { poolWakeRetry: noop, poolStartWatch: noop, poolStallWatch: noop, poolStallMail: noop });
  const planner = loadTs('src/main/poolAssignment.ts'), plan = planner.planPoolClaim;
  const passes = [];
  stub('src/main/poolAssignment.ts', { planPoolClaim: (cards, s) => { passes.push({ cards, state: s }); return plan(cards, s); } });

  pool.runPoolPass();
  await hiveNow.flushWrites();
  assert.equal(passes[0].state.focus, 'WWR');
  // canLaunch asks the machine which engines can start, which a test machine does not answer.
  assert.equal(plan(passes[0].cards, { ...passes[0].state, canLaunch: undefined }).cardId, 'new');
});

// ---- phone page ----

test('phone page shows why the focused project cannot start', async () => {
  const note = 'No pool worker takes WWR, so its cards will not start.';
  const p = await page(state({ ...set('WWR'), note }));
  assert.match(p.main.textContent, /No pool worker takes WWR/);
});

const state = (projectFocus) => ({ live: true, asks: [], board: [], agents: [], mergeProgress: [], projectFocus });
const set = (focus) => ({ focus, projects: PROJECTS });
const focusSelect = (p) => p.main.all((n) => n.tagName === 'SELECT' && n.dataset.key === 'project-focus')[0];
const shown = (sel) => sel.children.find((o) => o.value === sel.value).textContent;

async function page(...states) {
  const p = await bootPage(states);
  p.tab('tasks');
  return p;
}

test('phone page shows the saved focus and "No focus" with a labeled native select', async () => {
  const p = await page(state(set('PokeCamp')), state(set(null)));
  assert.match(p.main.textContent, /Project focus/);
  const sel = focusSelect(p);
  assert.deepEqual(sel.children.map((o) => o.textContent), ['No focus', ...PROJECTS]);
  assert.equal(shown(sel), 'PokeCamp');
  await p.poll();
  assert.equal(shown(focusSelect(p)), 'No focus');
});

test('phone page shows loading, never "No focus", until the focus is read', async () => {
  const p = await page(state(null), state(set('WWR')));
  const sel = focusSelect(p);
  assert.equal(sel.disabled, true);
  assert.deepEqual(sel.children.map((o) => o.textContent), ['Loading...']);
  assert.doesNotMatch(p.main.textContent, /No focus/);
  await p.poll();
  assert.equal(shown(focusSelect(p)), 'WWR');
});

test('phone page POSTs the choice, and null for "No focus"', async () => {
  const p = await page(state(set(null)));
  let sel = focusSelect(p);
  sel.value = 'WWR';
  sel.onchange();
  sel = focusSelect(p);
  sel.value = '';
  sel.onchange();
  assert.deepEqual(p.posts, [{ url: '/api/project-focus', body: { project: 'WWR' } }, { url: '/api/project-focus', body: { project: null } }]);
});

test('phone page shows a failed save and goes back to the real value, every time it fails', async () => {
  const refused = { ok: false, error: 'Focus not saved: disk full', live: true, asks: [], board: [], agents: [], mergeProgress: [], projectFocus: set('PokeCamp') };
  const p = await page(refused);
  for (let n = 0; n < 2; n++) {
    const sel = focusSelect(p);
    sel.value = 'WWR';
    sel.onchange();
    await p.settle();
    assert.match(p.main.textContent, /Focus not saved: disk full/);
    assert.equal(shown(focusSelect(p)), 'PokeCamp');
  }
});

test('a poll while the focus select is open neither replaces, moves nor changes it; the change shows once it is left', async () => {
  const p = await page(state(set('PokeCamp')), { ...state(set('WWR')), mergeOnly: true });
  const sel = focusSelect(p);
  p.document.activeElement = sel;
  let detached = 0;
  const remove = p.main.removeChild.bind(p.main);
  p.main.removeChild = (n) => { if (n.all((c) => c === sel).length) detached++; return remove(n); };
  await p.poll();
  assert.match(p.main.textContent, /merge-only on/, 'the rest of the page follows the poll');
  assert.equal(focusSelect(p), sel);
  assert.equal(shown(sel), 'PokeCamp');
  assert.equal(detached, 0);
  p.document.activeElement = null;
  await p.poll();
  assert.equal(shown(focusSelect(p)), 'WWR');
});

// ---- desktop title bar ----

function loadTitleBar() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/ProjectFocusSelect.tsx'), 'utf8');
  const out = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const mod = { exports: {} };
  new Function('React', 'module', 'exports', 'require', out)(React, mod, mod.exports, require);
  return mod.exports.ProjectFocusSelect;
}

test('desktop title bar shows loading, never "No focus", before the first answer', () => {
  const html = renderToStaticMarkup(React.createElement(loadTitleBar()));
  assert.match(html, /<select[^>]*disabled[^>]*>.*Loading\.\.\./);
  assert.doesNotMatch(html, /No focus/);
});
