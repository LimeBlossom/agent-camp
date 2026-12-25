'use strict';

// Card camp-restart-banner-every-path: the restart banner shows while Camp waits on a wrap-up, whichever
// path started it, without setting the pending-restart state that holds new work.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { indexSource } = require('../test-support/main-source.cjs');
const loadTs = require('../test-support/load-ts.cjs');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const compile = (text) => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

const shared = () => loadTs('src/shared/campWrapUp.ts');

const source = indexSource();
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
// indexSource leaves out the cross-module setters, so setCampShutdown is read from mainStall itself.
const stallSource = read('src/main/mainStall.ts');
const stallAst = ts.createSourceFile('mainStall.ts', stallSource, ts.ScriptTarget.Latest, true);
const named = (name, from = ast) => {
  const ast = from;
  const node = ast.statements.find((n) => (ts.isFunctionDeclaration(n) && n.name?.text === name)
    || (ts.isVariableStatement(n) && n.declarationList.declarations.some((d) => d.name.getText(ast) === name)));
  assert.ok(node, `production ${name} exists in src/main`);
  return node.getText(ast).replace(/^export /, '');
};
const load = (names, bindings) =>
  new Function(...Object.keys(bindings), `${compile(names.map((n) => named(n)).join('\n'))}\nreturn { ${names.join(',')} };`)(...Object.values(bindings));

/** Any touch of the pending-restart state (what holds new work and wakes) fails the test. */
const untouchable = new Proxy({}, { get: (_t, key) => { throw new Error(`restartPending.${String(key)} touched`); } });

function signal() {
  const sent = [];
  const campWrapUp = shared().createCampWrapUp((state) => sent.push(state));
  return { sent, campWrapUp };
}

function shutdownSetters() {
  const s = signal();
  const fns = new Function('campWrapUp', 'restartPending', 'campRestarts', `let campShutdown;
    ${compile(['setCampShutdown', 'cancelCampShutdown'].map((n) => named(n, stallAst)).join('\n'))}
    return { setCampShutdown, cancelCampShutdown };`)(s.campWrapUp, untouchable, { cancel: () => false });
  return { ...s, ...fns };
}

for (const label of ['restart', 'shutdown']) {
  test(`a ${label} wrap-up sets the banner and cancelling it clears the banner`, () => {
    const h = shutdownSetters();
    let cancelled = 0;
    h.setCampShutdown({ label, complete: async () => ({ ok: true }), cancel: () => { cancelled++; } });
    assert.deepEqual(h.campWrapUp.state(), { kind: label, cancellable: true });
    h.cancelCampShutdown();
    assert.equal(cancelled, 1);
    assert.equal(h.campWrapUp.state(), null);
    assert.deepEqual(h.sent, [{ kind: label, cancellable: true }, null]);
  });
}

test('title bar, Boss restart_camp and shutdown all start their wrap-up through setCampShutdown', () => {
  assert.match(read('src/main/mainPool.ts'), /setCampShutdown\(\{\s*label: 'restart'/);
  assert.match(source, /ipcMain\.handle\('hive:restartCampNow'[^\n]*restartCampNow\(/);
  assert.match(source, /setRestartCampHook\([\s\S]{0,300}return restartCampNow\(sender, request\)/);
});

test('campShutdown is assigned only by the two functions that publish the banner', () => {
  const writes = fs.readdirSync(path.join(__dirname, '..', 'src/main')).filter((f) => f.endsWith('.ts'))
    .flatMap((f) => read(`src/main/${f}`).match(/(?<![\w.])campShutdown = (?!=)[^\n]*/g) ?? []);
  assert.equal(writes.length, 2, writes.join(' | '));
});

test('an install restart (tools/camp-restart) sets the banner for its drain and clears it when the quit fails', () => {
  const s = signal();
  let deps;
  load(['quitForExternalRestart'], {
    createQuitForExternalRestart: (d) => { deps = d; return () => {}; },
    externalRestartQuitting: false, allowQuit: false,
    setExternalRestartQuitting: () => {}, setAllowQuit: () => {}, quitWatchdog: {},
    hive: { holdGateDrain: () => {}, releaseGateDrain: () => {} },
    restartPending: untouchable, campWrapUp: s.campWrapUp
  });
  deps.holdLane();
  assert.deepEqual(s.campWrapUp.state(), { kind: 'restart', cancellable: false });
  deps.releaseLane();
  assert.equal(s.campWrapUp.state(), null);
});

test('a cancelled wrap-up leaves an install drain that is still running on the banner', () => {
  const s = signal();
  s.campWrapUp.external(true);
  s.campWrapUp.wrapUp('restart');
  s.campWrapUp.wrapUp(undefined);
  assert.deepEqual(s.campWrapUp.state(), { kind: 'restart', cancellable: false });
});

/**
 * Mounts a production banner with its own useState/useEffect slots and a fake window.cth, so its
 * subscriptions run and each html() call draws what the pushed state would.
 */
function mount(file, name, cth) {
  const slots = [];
  const effects = [];
  let cursor = 0;
  const react = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (next) => { slots[i] = next; }];
    },
    useEffect(run) { effects.push(run); }
  };
  const stubs = {
    react,
    './PixelButton': { PixelButton: ({ children }) => React.createElement('button', null, children) }
  };
  const module = { exports: {} };
  const output = ts.transpileModule(read(file), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function('module', 'exports', 'require', 'window', output)(module, module.exports,
    (id) => stubs[id] ?? (id.startsWith('../../../shared/') ? loadTs(`src/shared/${path.basename(id)}.ts`) : require(id)), { cth });
  let mounted = false;
  return () => {
    cursor = 0;
    effects.length = 0;
    const html = renderToStaticMarkup(React.createElement(module.exports[name]));
    if (!mounted) { mounted = true; effects.forEach((run) => run()); }
    return html;
  };
}

/** The restart banner fed by a real wrap-up signal and a pushable pending-restart state. */
function mountRestartBanner() {
  let pushWrapUp;
  let pushPending;
  const signal = shared().createCampWrapUp((state) => pushWrapUp(state));
  const html = mount('src/renderer/src/components/RestartPendingBanner.tsx', 'RestartPendingBanner', {
    onCampWrapUp: (f) => { pushWrapUp = f; },
    onRestartPending: (f) => { pushPending = f; }
  });
  html();
  return { html, signal, pending: (state) => pushPending(state) };
}

const PENDING_SHUTDOWN = { kind: 'shutdown', working: [], waiting: ['a merge'] };

test('the restart banner draws a wrap-up with no pending restart, and clears when it is cancelled', () => {
  const banner = mountRestartBanner();
  assert.equal(banner.html(), '');
  banner.signal.wrapUp('restart');
  assert.match(banner.html(), /data-testid="restart-banner"[\s\S]*Restart pending[\s\S]*Agents are wrapping up[\s\S]*<button>Cancel restart<\/button>/);
  banner.signal.wrapUp(undefined);
  assert.equal(banner.html(), '');
});

const bannerCount = (html) => html.split('data-testid="restart-banner"').length - 1;

test('a restart wrap-up shows its own banner and cancel beside an unfired shutdown', () => {
  const banner = mountRestartBanner();
  banner.pending(PENDING_SHUTDOWN);
  banner.signal.wrapUp('restart');
  const html = banner.html();
  assert.equal(bannerCount(html), 2);
  assert.match(html, /Restart pending[\s\S]*wrapping up[\s\S]*<button>Cancel restart<\/button>/);
  assert.match(html, /Shutdown pending[\s\S]*New work is held\.[\s\S]*<button>Cancel shutdown<\/button>/);
  assert.doesNotMatch(html, /Shutdown now/, 'Camp refuses it while already closing');
});

test('a fired shutdown wrapping up reads as one shutdown banner', () => {
  const banner = mountRestartBanner();
  banner.pending({ ...PENDING_SHUTDOWN, firedAt: '2026-12-23T00:00:00.000Z' });
  banner.signal.wrapUp('shutdown');
  const html = banner.html();
  assert.equal(bannerCount(html), 1);
  assert.match(html, /Shutdown pending/);
});

test('a shutdown wrap-up over an unfired shutdown reads as one banner that cancels it', () => {
  const banner = mountRestartBanner();
  banner.pending(PENDING_SHUTDOWN);
  banner.signal.wrapUp('shutdown');
  const html = banner.html();
  assert.equal(bannerCount(html), 1);
  assert.match(html, /<button>Cancel shutdown<\/button>/);
  assert.doesNotMatch(html, /New work is held/);
});

test('the banner says work goes on until the tool phase of a restart or shutdown (card 914)', () => {
  const banner = mountRestartBanner();
  banner.signal.restart('gate');
  assert.match(banner.html(), /Restart pending[\s\S]*merge test\. Work goes on\.[\s\S]*<button>Cancel restart<\/button>/);
  banner.signal.restart('tools');
  assert.match(banner.html(), /Agents are wrapping up/);
  banner.signal.restart(undefined);
  assert.equal(banner.html(), '');
  banner.pending({ ...PENDING_SHUTDOWN, phase: 'gate' });
  assert.match(banner.html(), /Shutdown pending[\s\S]*merge test\. Work goes on\./);
  assert.doesNotMatch(banner.html(), /New work is held/);
  banner.pending({ ...PENDING_SHUTDOWN, phase: 'tools' });
  assert.match(banner.html(), /New work is held\./);
});

/** The production Cancel handler of a wrap-up, run against a wrap-up label and a pending state. */
function cancelWrapUp(label, state, { wrappingUp = true, cancelled = [], mails = [] } = {}) {
  let call;
  const find = (n) => {
    if (ts.isCallExpression(n) && n.arguments[0]?.text === 'app:cancelClosingTime') call = n;
    ts.forEachChild(n, find);
  };
  find(ast);
  assert.ok(call, 'production cancel handler exists');
  const cleared = [];
  new Function('closingTime', 'campShutdown', 'cancelCampShutdown', 'mailCampBoss', 'restartPending',
    compile(`(${call.arguments[1].getText(ast)})();`))(
    { cancel: () => wrappingUp }, label && { label }, (by) => { cancelled.push(by); }, (subject) => { mails.push(subject); },
    { state: () => state, cancel: (_by, reason) => { cleared.push(reason); } });
  return cleared;
}

test('cancelling a restart wrap-up keeps an unfired shutdown and its hold', () => {
  assert.deepEqual(cancelWrapUp('restart', PENDING_SHUTDOWN), []);
  assert.deepEqual(cancelWrapUp('shutdown', PENDING_SHUTDOWN), ['wrap-up cancelled']);
  assert.deepEqual(cancelWrapUp('shutdown', { ...PENDING_SHUTDOWN, firedAt: 'x' }), ['wrap-up cancelled']);
});

test('the banner cancels a restart that has no wrap-up yet, and only a shutdown is mailed from here', () => {
  const seen = { wrappingUp: false, cancelled: [], mails: [] };
  assert.deepEqual(cancelWrapUp(undefined, null, seen), []);
  assert.deepEqual(seen.cancelled, ['lime']);
  cancelWrapUp('restart', null, { ...seen, wrappingUp: true });
  assert.deepEqual(seen.mails, [], 'the restart mails its own cancel');
  cancelWrapUp('shutdown', null, { ...seen, wrappingUp: true });
  assert.deepEqual(seen.mails, ['Camp shutdown cancelled']);
});

test('the restart banner and Merge Only both draw at once', () => {
  const restart = mountRestartBanner();
  let pushMergeOnly;
  const mergeOnly = mount('src/renderer/src/components/MergeOnlyBanner.tsx', 'MergeOnlyBanner', { onMergeOnly: (f) => { pushMergeOnly = f; } });
  mergeOnly();
  restart.signal.wrapUp('restart');
  pushMergeOnly(true);
  assert.match(mergeOnly(), /data-testid="merge-only-banner"/);
  assert.match(restart.html(), /data-testid="restart-banner"/);
});

test('banner content: each wrap-up kind has its title and cancel label, none shows nothing', () => {
  const { wrapUpBanner } = shared();
  assert.equal(wrapUpBanner(null), null);
  assert.equal(wrapUpBanner({ kind: 'restart', cancellable: true }).title, 'Restart pending');
  assert.equal(wrapUpBanner({ kind: 'restart', cancellable: true }).cancelLabel, 'Cancel restart');
  assert.equal(wrapUpBanner({ kind: 'shutdown', cancellable: true }).cancelLabel, 'Cancel shutdown');
  assert.equal(wrapUpBanner({ kind: 'restart', cancellable: false }).cancelLabel, null);
});

test('the wrap-up banner sits in the same stack as Merge Only and reaches the renderer', () => {
  assert.match(read('src/renderer/src/App.tsx'), /<RestartPendingBanner \/>\s*<MergeOnlyBanner \/>/);
  const banner = read('src/renderer/src/components/RestartPendingBanner.tsx');
  assert.match(banner, /onCampWrapUp/);
  assert.match(banner, /cancelClosingTime\(\)/);
  assert.match(read('src/preload/index.ts'), /'hive:campWrapUp'/);
  assert.match(read('src/shared/hostChannels.ts'), /'hive:campWrapUp'/);
  assert.match(source, /ipcMain\.handle\('hive:campWrapUp', \(\) => campWrapUp\.state\(\)\)/);
});
