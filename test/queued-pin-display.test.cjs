'use strict';

// snip-20261222-140303: Lime picked a model in the Boss pin row while the Boss was busy and the row kept the old
// pin, because the pick is only queued until a quiet point and nothing on the desktop read the queue.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');

const OPUS = { provider: 'claude', model: 'claude-opus-5-6' };
const HYDROGEN = { provider: 'claude', model: 'claude-hydrogen' };

function rig({ live = true } = {}) {
  const s = { quiet: false, godPin: HYDROGEN, gone: false, seen: [] };
  const sw = createModelSwitcher({
    now: () => 0,
    agent: (id) => (s.gone ? null : { id, name: 'Pikachu', isGod: true, current: HYDROGEN, walk: [OPUS, HYDROGEN], live }),
    quiet: () => s.quiet,
    closing: () => false,
    choices: () => [OPUS, HYDROGEN],
    persistPin: (_id, entry) => { s.godPin = entry; },
    persistEngine: () => {},
    storedPin: () => s.godPin,
    restart: async () => true,
    ledger: () => {},
    queueChanged: (id) => { s.seen.push(sw.queuedPick(id)); }
  });
  const pick = (entry = OPUS) => sw.switchAgentModel('boss', entry, 'desktop', { confirmBoss: true });
  return { s, sw, pick };
}

test('a pick the Boss is too busy to take is reported as queued, with the stored pin untouched', async () => {
  const { s, sw, pick } = rig();
  assert.equal((await pick()).state, 'pending');
  assert.deepEqual(sw.queuedPick('boss'), OPUS);
  assert.deepEqual(s.godPin, HYDROGEN, 'the pin is not persisted early');
  assert.deepEqual(s.seen.at(-1), OPUS, 'open windows are told');
});

test('once applied the queued pick ends and the pin is the new one', async () => {
  const { s, sw, pick } = rig();
  await pick();
  s.quiet = true;
  await sw.tick();
  assert.equal(sw.queuedPick('boss'), null);
  assert.deepEqual(s.godPin, OPUS);
  assert.equal(s.seen.at(-1), null, 'open windows are told it applied');
});

test('a cancelled or dropped queued pick goes away and leaves the real pin', async () => {
  for (const cancel of [(r) => r.sw.restorePin('boss', HYDROGEN), (r) => { r.s.gone = true; return r.sw.tick(); }, (r) => r.pick(HYDROGEN)]) {
    const r = rig();
    await r.pick();
    await cancel(r);
    assert.equal(r.sw.queuedPick('boss'), null);
    assert.deepEqual(r.s.godPin, HYDROGEN);
    assert.equal(r.s.seen.at(-1), null);
  }
});

test('a queued fresh restart is not a pick', async () => {
  const { sw } = rig();
  await sw.freshRestart('boss', 'checkpoint');
  assert.equal(sw.queuedPick('boss'), null);
});

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const ts = require('typescript');
const toJs = (src) => ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React }
}).outputText;

/** The source from `from` through the first `to` after it. */
function slice(src, from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  assert.ok(a >= 0 && b >= 0, 'source moved: ' + from);
  return src.slice(a, b + to.length);
}

/** Main's own queued-pick push, IPC handlers and clear path, and preload's own bridge entries, over one switcher. */
function wire({ godPin = HYDROGEN } = {}) {
  const s = { quiet: false, godPin };
  const engine = read('src/main/mainEngine.ts');
  const handlers = {};
  const listeners = new Map();
  const allWindows = [{
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel, ...args) => { for (const l of listeners.get(channel) ?? []) l({}, ...args); }
    }
  }];
  const queueChanged = new Function('allWindows', toJs('const o = {' + slice(engine, 'queueChanged: (id) => {', '\n    },') + '};') + 'return o.queueChanged;')(allWindows);
  const sw = createModelSwitcher({
    now: () => 0,
    agent: (id) => ({ id, name: 'Pikachu', isGod: true, current: HYDROGEN, walk: [OPUS, HYDROGEN], live: true }),
    quiet: () => s.quiet,
    closing: () => false,
    choices: () => [OPUS, HYDROGEN],
    persistPin: (_id, entry) => { s.godPin = entry; },
    persistEngine: () => {},
    storedPin: () => s.godPin,
    restart: async () => true,
    ledger: () => {},
    queueChanged
  });
  const view = () => ({ id: 'boss', isGod: true, current: HYDROGEN, pin: s.godPin });
  const mainJs = toJs([
    slice(engine, 'export function clearAgentPinDetailed', '\n}\n'),
    slice(engine, 'export function clearAgentPin(', '\n}\n'),
    slice(engine, "ipcMain.handle('engine:clearPin'", '\n  });'),
    slice(engine, "ipcMain.handle('engine:queuedPick'", '\n')
  ].join('\n').replace(/^export /gm, ''));
  const clearDetailed = new Function(
    'ipcMain', 'modelSwitcher', 'limitRosterAgents', 'agentPicker', 'agentWalk', 'applyBalancerPatches', 'allWindows',
    mainJs + '\nreturn clearAgentPinDetailed;'
  )(
    { handle: (channel, fn) => { handlers[channel] = fn; } },
    sw,
    () => ({ live: [view()], dormant: [] }),
    { forget: () => {} },
    () => ({ walk: [] }),
    (patches) => { if (patches[0].pin === null) s.godPin = null; },
    allWindows
  );
  const ipcRenderer = {
    invoke: async (channel, ...args) => handlers[channel]({}, ...args),
    on: (channel, l) => { listeners.set(channel, [...(listeners.get(channel) ?? []), l]); },
    removeListener: (channel, l) => { listeners.set(channel, (listeners.get(channel) ?? []).filter((x) => x !== l)); }
  };
  const preload = read('src/preload/index.ts');
  const bridge = new Function('ipcRenderer', toJs('const o = {' + [
    slice(preload, '  clearAgentPin: (', '\n'),
    slice(preload, '  queuedPick: (', '\n'),
    slice(preload, '  onQueuedPickChanged: (', '\n  },')
  ].join('\n') + '};') + 'return o;')(ipcRenderer);
  const pick = (entry) => sw.switchAgentModel('boss', entry, 'desktop', { confirmBoss: true });
  return { s, sw, bridge, pick, clearDetailed, listeners };
}

/** Enough of React to mount a tree with useState and useEffect and re-render it after a state change. */
function hooksReact() {
  const slots = new Map();
  let at = null;
  const slot = (init) => {
    const list = slots.get(at.key) ?? slots.set(at.key, []).get(at.key);
    const i = at.i++;
    if (!(i in list)) list[i] = init();
    return list[i];
  };
  const React = {
    Fragment: Symbol('fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length > 1 ? children : children[0] } }),
    useState: (init) => {
      const cell = slot(() => ({ v: init }));
      return [cell.v, (v) => { cell.v = v; }];
    },
    useEffect: (fn, deps) => {
      const cell = slot(() => ({}));
      if (cell.deps && deps.every((d, i) => d === cell.deps[i])) return;
      cell.off?.();
      cell.deps = deps;
      cell.off = fn();
    }
  };
  const expand = (node, key) => {
    if (Array.isArray(node)) return node.flatMap((n, i) => expand(n, key + '.' + i));
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node !== 'object') return [String(node)];
    if (node.type === React.Fragment) return expand(node.props.children, key + '.f');
    if (typeof node.type === 'function') {
      at = { key, i: 0 };
      return expand(node.type(node.props), key + '.c');
    }
    return [{ type: node.type, props: node.props, children: expand(node.props.children, key + '.h') }];
  };
  return { React, render: (element) => expand(element, 'root') };
}

const textOf = (nodes) => nodes.map((n) => (typeof n === 'string' ? n : textOf(n.children))).join('');
const find = (nodes, match) => nodes.flatMap((n) => (typeof n === 'string' ? [] : [...(match(n) ? [n] : []), ...find(n.children, match)]));

const ROWS = [
  { file: 'CommandCenterPanel.tsx', testid: 'boss-pin', end: '</WithQueuedPin>\n                </div>' },
  { file: 'EditAgentModal.tsx', testid: 'agent-pin', end: '</WithQueuedPin>\n                </div>' }
];

/** The panel's own pin row markup, with the real queued-pick component, over `app`'s bridge. */
function mountRow({ file, testid, end }, app) {
  const { React, render } = hooksReact();
  const tierEntryText = (e) => e.model;
  const component = { exports: {} };
  new Function('React', 'module', 'exports', 'require', toJs(read('src/renderer/src/components/QueuedPin.tsx')))(
    React, component, component.exports,
    (name) => (name === 'react' ? React : name === './ModelTiersEditor' ? { tierEntryText } : loadTs('src/shared/modelBalance.ts'))
  );
  const src = read('src/renderer/src/components/' + file);
  const marker = src.indexOf('data-testid="' + testid + '"');
  const row = slice(src.slice(src.lastIndexOf('<div', marker)), '<div', end);
  const scope = {
    React, WithQueuedPin: component.exports.WithQueuedPin, tierEntryText,
    a: { id: 'boss', name: 'Pikachu' }, agent: { id: 'boss', name: 'Pikachu' },
    pinChoices: [OPUS, HYDROGEN], pinKey: (e) => e.model, pinExclusion: undefined,
    showErr: () => {}, chipStyle: () => ({}), accent: 'x', PixelButton: 'button',
    window: { cth: app.bridge }
  };
  const draw = new Function(...Object.keys(scope), 'bossPin', 'pin', toJs('const row = () => (' + row + ');') + 'return row();');
  const view = () => render(React.createElement(() => draw(...Object.values(scope), app.s.godPin, app.s.godPin), null));
  const shown = async () => {
    view();
    // The queued pick arrives over the async bridge; one turn of the loop settles it.
    await new Promise((resolve) => setImmediate(resolve));
    const tree = view();
    const clear = find(tree, (n) => n.type === 'button' && textOf([n]) === 'clear pin')[0];
    const line = textOf(find(tree, (n) => n.type === 'span' && textOf([n]) !== 'Pin'));
    return { line, clear, placeholder: textOf(find(tree, (n) => n.type === 'option').slice(0, 1)) };
  };
  return { shown, view };
}

for (const spec of ROWS) {
  test(spec.file + ': the pin row shows the queued pick while the agent is busy, then the applied pin', async (t) => {
    const app = wire();
    const before = global.window;
    global.window = { cth: app.bridge };
    t.after(() => { global.window = before; });
    const row = mountRow(spec, app);
    assert.match((await row.shown()).line, /claude-hydrogen/);
    assert.equal((await app.pick(OPUS)).state, 'pending');
    const queued = await row.shown();
    assert.match(queued.line, /claude-opus-5-6, switching when Pikachu is idle/);
    assert.doesNotMatch(queued.line, /hydrogen/);
    assert.ok(queued.clear, 'clear pin stays while a pick is queued');
    app.s.quiet = true;
    await app.sw.tick();
    const applied = await row.shown();
    assert.match(applied.line, /claude-opus-5-6/);
    assert.doesNotMatch(applied.line, /switching when/);
  });

  for (const [label, godPin] of [['over a stored pin', HYDROGEN], ['with no stored pin', null]]) {
    test(spec.file + ': clear pin ' + label + ' drops the queued pick too, so it never applies', async (t) => {
      const app = wire({ godPin });
      const before = global.window;
      global.window = { cth: app.bridge };
      t.after(() => { global.window = before; });
      const row = mountRow(spec, app);
      await app.pick(OPUS);
      (await row.shown()).clear.props.onClick();
      await new Promise((resolve) => setImmediate(resolve));
      const cleared = await row.shown();
      assert.equal(cleared.line, '');
      assert.equal(cleared.clear, undefined);
      assert.equal(cleared.placeholder, 'none: pin a model…');
      app.s.quiet = true;
      await app.sw.tick();
      assert.equal(app.s.godPin, null, 'the cancelled pick is not applied later');
    });
  }
}

test('clearing only a queued pick reports that something was cleared, and leaves a queued fresh restart', async () => {
  const app = wire({ godPin: null });
  await app.pick(OPUS);
  assert.deepEqual(app.clearDetailed('boss'), { ok: true, cleared: true });
  await app.sw.freshRestart('boss', 'checkpoint');
  app.clearDetailed('boss');
  assert.equal(app.sw.status('boss')?.state, 'pending', 'the restart is still queued');
});

test('a pick cleared while an earlier restart is awaited is not applied', async () => {
  let release;
  const stored = {};
  const sw = createModelSwitcher({
    now: () => 0,
    agent: (id) => ({ id, name: id, isGod: false, current: HYDROGEN, walk: [OPUS, HYDROGEN], live: true }),
    quiet: () => quiet,
    closing: () => false,
    choices: () => [OPUS, HYDROGEN],
    persistPin: (id, entry) => { stored[id] = entry; },
    persistEngine: () => {},
    storedPin: (id) => stored[id] ?? null,
    restart: (id) => (id === 'first' ? new Promise((resolve) => { release = () => resolve(true); }) : Promise.resolve(true)),
    ledger: () => {}
  });
  let quiet = false;
  await sw.switchAgentModel('first', OPUS, 'desktop');
  await sw.switchAgentModel('second', OPUS, 'desktop');
  quiet = true;
  const ticking = sw.tick();
  assert.equal(sw.cancelPick('second'), true);
  release();
  await ticking;
  assert.equal(stored.second, undefined);
});
