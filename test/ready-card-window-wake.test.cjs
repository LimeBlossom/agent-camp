'use strict';

// Card camp-idle-ready-card-not-started, causes C and D, on the real store and the real wake code.
// C: 15:05:48 the hive host hung and died with every terminal; the window kept the dead workers on its floor list, so
//    no wake reached them until the stall ladder 15 to 19 minutes later.
// D: tepig 12:24:36 and bulbasaur 12:25:26 both started at 12:27:28, when charmander's slow start ended.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) };
let spawn = async () => ({ ok: true });
let listPtys = async () => [];
const cth = new Proxy({}, { get: (_t, k) => {
  if (k === 'spawnPty') return (o) => spawn(o);
  if (k === 'listPtys') return () => listPtys();
  if (/^on[A-Z]/.test(k)) return () => () => {};
  if (/Sync$/.test(k)) return () => null;
  return async () => undefined;
} });
globalThis.window = Object.assign(globalThis, { cth, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) });
const classList = { add() {}, remove() {}, toggle() {} };
globalThis.document = { documentElement: { style: { setProperty() {} }, classList, setAttribute() {}, dataset: {} }, body: { classList }, addEventListener() {}, createElement: () => ({ style: {} }) };

const loadTs = require('../test-support/load-ts.cjs');
const { useStore } = loadTs('src/renderer/src/store/store.ts');
const { useRestoreTeam, wakeDormantAgent } = loadTs('src/renderer/src/hooks/useRestoreTeam.ts');

const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
const worker = (id, extra = {}) => ({ id, name: id, ptyId: 'pty-' + id, cwd: '/tmp', command: 'claude', provider: 'claude', status: 'idle', ...extra });
const ids = (list) => list.map((a) => a.id);
const floor = () => ids(useStore.getState().agents);
const asleep = () => ids(useStore.getState().restorableAgents);
const setFloor = (agents, restorableAgents) => useStore.setState({ agents, restorableAgents, feeds: {}, messageQueues: {}, selectedId: null, fullscreenAgentId: null });

let drain = async () => {};
// A start left open by a failed test would hold the next one's wakes.
test.afterEach(() => drain());

/** Spawns are answered by hand: end(id) ends that worker's start. */
function manualSpawns() {
  const asked = []; const open = new Map();
  drain = async () => {
    spawn = async () => ({ ok: true });
    for (const resolve of open.values()) resolve({ ok: true });
    await settle();
  };
  spawn = (o) => { asked.push(o); return new Promise((resolve) => open.set(o.hive.id, resolve)); };
  return { asked, askedIds: () => asked.map((o) => o.hive.id), end: async (id, res = { ok: true }) => {
    assert.ok(open.has(id), id + ' was asked to start');
    open.get(id)(res);
    await settle();
  } };
}

function fakeHost(state) {
  const subs = new Set();
  return {
    subs,
    set(s) { state = s; for (const cb of [...subs]) cb({ state: s }); },
    status: async () => ({ state }),
    onStatus(cb) { subs.add(cb); return () => subs.delete(cb); },
    pause: async () => {}
  };
}

/** Mounts App.tsx's own effect that compares the floor with main's terminals. Names it uses come from App.tsx's imports. */
function mountReconcile(hiveHost) {
  const file = path.join(__dirname, '../src/renderer/src/App.tsx');
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const effects = [];
  const visit = (n) => {
    if (ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && n.expression.expression.getText(sf) === 'useEffect' && n.getText(sf).includes('listPtys')) effects.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  assert.equal(effects.length, 1, 'one App effect reads the terminal list');
  const code = ts.transpileModule(effects[0].getText(sf), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let cleanup;
  const scope = { config: { onboardingComplete: true }, useEffect: (run) => { cleanup = run(); }, useStore, hiveHost };
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s)) continue;
    const names = s.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) continue;
    for (const { name } of names.elements) {
      if (name.text in scope || !new RegExp('\\b' + name.text + '\\b').test(code)) continue;
      const from = s.moduleSpecifier.text.replace(/^@shared\//, 'src/shared/').replace(/^(@|\.)\//, 'src/renderer/src/');
      scope[name.text] = loadTs(from + '.ts')[name.text];
    }
  }
  new Function(...Object.keys(scope), code)(...Object.values(scope));
  return () => cleanup?.();
}

test('C: a worker whose terminal died with the hive host can be woken once the host is back', async () => {
  const host = fakeHost('ready');
  setFloor([worker('c1'), worker('c2')], []);
  listPtys = async () => [{ id: 'pty-c1' }, { id: 'pty-c2' }];
  const unmount = mountReconcile(host);
  await settle();
  assert.deepEqual(floor(), ['c1', 'c2'], 'live workers stay on the floor');

  listPtys = async () => { throw new Error('hive down'); };
  host.set('down');
  await settle();
  assert.deepEqual(floor(), ['c1', 'c2'], 'a host that does not answer proves nothing about its terminals');

  listPtys = async () => [{ id: 'pty-c2' }];
  host.set('starting');
  host.set('ready');
  await settle();
  assert.deepEqual(floor(), ['c2']);
  assert.deepEqual(asleep(), ['c1']);
  const spawns = manualSpawns();
  assert.equal(wakeDormantAgent('c1', null), true, 'the 5 s wake loop reaches it');
  await settle();
  assert.deepEqual(spawns.askedIds(), ['c1']);
  await spawns.end('c1');

  listPtys = async () => [];
  host.set('down');
  host.set('ready');
  await settle();
  assert.deepEqual(asleep().sort(), ['c1', 'c2'], 'every return of the host is checked, not only the first');
  unmount();
  assert.equal(host.subs.size, 0, 'an unmounted window stops listening');
});

test('C: a worker that started while the terminal list was being read stays on the floor', async () => {
  const host = fakeHost('ready');
  setFloor([worker('dead')], []);
  listPtys = async () => [{ id: 'pty-dead' }];
  const unmount = mountReconcile(host);
  await settle();
  let answer;
  listPtys = () => new Promise((r) => { answer = r; });
  host.set('down');
  host.set('ready');
  await settle();
  assert.ok(answer, 'the terminal list is read again when the host returns');
  useStore.getState().addAgent(worker('fresh'));
  answer([]);
  await settle();
  assert.deepEqual(floor(), ['fresh']);
  assert.deepEqual(asleep(), ['dead']);
  unmount();
});

test('C: the Boss keeps its floor card when the host returns; its own respawn replaces it', async () => {
  const host = fakeHost('ready');
  setFloor([worker('god', { isGod: true }), worker('w')], []);
  listPtys = async () => [{ id: 'pty-god' }, { id: 'pty-w' }];
  const unmount = mountReconcile(host);
  await settle();
  listPtys = async () => [];
  host.set('down');
  host.set('ready');
  await settle();
  assert.deepEqual(floor(), ['god']);
  assert.deepEqual(asleep(), ['w']);
  unmount();
});

test('D: a wake starts while another worker is still starting, and keeps its pool claim', async () => {
  const spawns = manualSpawns();
  setFloor([], [worker('d-slow'), worker('d-ready')]);
  assert.equal(wakeDormantAgent('d-slow', null), true);
  await settle();
  assert.equal(wakeDormantAgent('d-ready', null, false, 'claim-9'), true);
  await settle();
  assert.deepEqual(spawns.askedIds(), ['d-slow', 'd-ready']);
  assert.equal(spawns.asked[1].poolClaimId, 'claim-9');
  await spawns.end('d-ready');
  assert.deepEqual(floor(), ['d-ready'], 'it is on the floor before the slow start ends');
  await spawns.end('d-slow');
  assert.deepEqual(floor().sort(), ['d-ready', 'd-slow']);
  assert.deepEqual(asleep(), []);
});

test('D: a worker woken again during its own start is spawned once', async () => {
  const spawns = manualSpawns();
  setFloor([], [worker('once')]);
  wakeDormantAgent('once', null);
  await settle();
  wakeDormantAgent('once', null, true);
  await settle();
  assert.deepEqual(spawns.askedIds(), ['once']);
  await spawns.end('once');
  assert.deepEqual(spawns.askedIds(), ['once']);
  assert.deepEqual(floor(), ['once']);
});

test('D: a forced wake asked for during a start that then fails is still made', async () => {
  const spawns = manualSpawns();
  const { error } = console;
  console.error = () => {};
  try {
    setFloor([], [worker('again')]);
    wakeDormantAgent('again', null);
    await settle();
    wakeDormantAgent('again', null, true);
    await spawns.end('again', { ok: false, error: 'jail not ready' });
    assert.deepEqual(spawns.askedIds(), ['again', 'again']);
    await spawns.end('again');
    assert.deepEqual(floor(), ['again']);
  } finally { console.error = error; }
});

test('D: Restore team keeps the roster order, and a wake does not wait for its slowest worker', async () => {
  const React = require('react');
  const { renderToString } = require('react-dom/server');
  let restoreTeam;
  renderToString(React.createElement(() => { restoreTeam = useRestoreTeam(null).restoreTeam; return null; }));
  const spawns = manualSpawns();
  setFloor([], [worker('r1'), worker('r2')]);
  const batch = restoreTeam();
  await settle();
  useStore.setState({ restorableAgents: [...useStore.getState().restorableAgents, worker('late')] });
  wakeDormantAgent('late', null);
  await spawns.end('r2');
  assert.deepEqual(spawns.askedIds(), ['r1', 'r2', 'late']);
  await spawns.end('late');
  await spawns.end('r1');
  await batch;
  assert.deepEqual(floor().filter((id) => id !== 'late'), ['r1', 'r2'], 'r2 answered first and still sits after r1');
  assert.ok(floor().includes('late'));
});
