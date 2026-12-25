'use strict';

// Card 692: Camp came up on the office floor although config named an installed
// pack. In host mode a theme list call made before the hive host is ready is
// rejected 'hive down' after 10s, the loader ran once, and nothing logged why.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { writeFixturePack } = require('../test-support/theme-pack-fixture.cjs');
const { withFakeDom } = require('../test-support/fake-theme-dom.cjs');
const { until } = require('../test-support/wait.cjs');

const main = () => loadTs('src/main/themePacks.ts');
const recovery = () => loadTs('src/renderer/src/scene/office/themePackRecovery.ts');
const registry = () => loadTs('src/renderer/src/scene/office/themeRegistry.ts');
const loader = () => loadTs('src/renderer/src/scene/office/themePacks.ts');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'md-pack-recovery-'));

function apiFor(dir) {
  const m = main();
  return {
    themePacks: async () => m.scanThemePacks(dir, () => {}),
    themePackAsset: async (id, rel) => {
      const buf = m.readThemePackAsset(dir, id, rel, () => {});
      return buf ? new Uint8Array(buf) : null;
    },
  };
}

function fakeHost(state = 'in-process') {
  const listeners = new Set();
  return {
    listening: () => listeners.size > 0,
    status: async () => ({ state }),
    onStatus(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    pause: async () => {},
    set(next) { state = next; for (const cb of [...listeners]) cb({ state }); },
  };
}

/** Runs one recovery for 'meadow' and reports what it told the app. */
async function recover(api, host = fakeHost()) {
  const seen = { recovered: [], gaveUp: [], lines: [] };
  const { warn, info } = console;
  console.warn = console.info = (m) => seen.lines.push(String(m));
  try {
    await recovery().recoverThemePack('meadow', {
      api, host,
      recovered: (id) => seen.recovered.push(id),
      gaveUp: (id) => seen.gaveUp.push(id),
    });
  } finally {
    Object.assign(console, { warn, info });
  }
  return seen;
}

const unregister = () => registry().unregisterTheme('meadow');

test('a list call that fails once then works: the pack loads and the app is told', () => withFakeDom(async () => {
  unregister();
  const dir = tmp();
  writeFixturePack(dir);
  const api = apiFor(dir);
  let calls = 0;
  const list = api.themePacks;
  api.themePacks = async () => { if (++calls === 1) throw new Error('hive down'); return list(); };
  const seen = await recover(api);
  assert.deepEqual(seen.recovered, ['meadow']);
  assert.deepEqual(seen.gaveUp, []);
  assert.equal(registry().getTheme('meadow').id, 'meadow');
  assert.ok(seen.lines.some((l) => l.startsWith('[themePacks]') && l.includes('hive down')), seen.lines.join('\n'));
}));

test('no list call is made while the hive host is down', () => withFakeDom(async () => {
  unregister();
  const dir = tmp();
  writeFixturePack(dir);
  recovery(); // throws here when there is no recovery, so the wait below cannot hang on it
  const host = fakeHost('starting');
  const api = apiFor(dir);
  const states = [];
  const list = api.themePacks;
  api.themePacks = async () => { states.push((await host.status()).state); if (states.at(-1) !== 'ready') throw new Error('hive down'); return list(); };
  const done = recover(api, host);
  await until(() => host.listening());
  host.set('ready');
  const seen = await done;
  assert.deepEqual(seen.recovered, ['meadow']);
  assert.deepEqual(states, ['ready']);
}));

test('one asset read that fails once then works: the pack loads', () => withFakeDom(async () => {
  unregister();
  const dir = tmp();
  writeFixturePack(dir);
  const api = apiFor(dir);
  const read = api.themePackAsset;
  let failed = null;
  api.themePackAsset = async (id, rel) => { if (!failed) { failed = rel; return null; } return read(id, rel); };
  const seen = await recover(api);
  assert.deepEqual(seen.recovered, ['meadow']);
  assert.ok(seen.lines.some((l) => l.startsWith('[themePacks]') && l.includes('meadow') && l.includes(failed)), seen.lines.join('\n'));
}));

test('a permanently broken pack: bounded attempts, the office floor, told once', () => withFakeDom(async () => {
  unregister();
  const dir = tmp();
  writeFixturePack(dir);
  fs.rmSync(path.join(dir, 'meadow', 'manifest.json'));
  const api = apiFor(dir);
  let calls = 0;
  const list = api.themePacks;
  api.themePacks = async () => { calls++; return list(); };
  const seen = await recover(api);
  assert.equal(calls, recovery().PACK_LOAD_ATTEMPTS);
  assert.deepEqual(seen.recovered, []);
  assert.deepEqual(seen.gaveUp, ['meadow']);
  assert.equal(registry().getTheme('meadow').id, 'office');
}));

test('the watcher recovers a named pack that is not registered, once per pack', () => withFakeDom(async () => {
  unregister();
  let theme = 'office';
  const subscribers = [];
  const started = [];
  recovery().watchForMissingPack({
    wanted: () => theme,
    subscribe: (cb) => subscribers.push(cb),
    recover: (id) => started.push(id),
  });
  assert.deepEqual(started, [], 'a built-in theme is never a missing pack');
  theme = 'friends';
  subscribers.forEach((cb) => cb());
  assert.deepEqual(started, [], 'an unbuilt built-in falls back to the office on purpose');
  theme = 'meadow';
  subscribers.forEach((cb) => cb());
  subscribers.forEach((cb) => cb());
  assert.deepEqual(started, ['meadow']);
  assert.equal(loader().packMissing('meadow'), true);
}));

test('renderer.log keeps [themePacks] lines', () => {
  const { keepRendererConsoleLine } = loadTs('src/shared/rendererLog.ts');
  assert.equal(keepRendererConsoleLine("[themePacks] skipping theme pack 'meadow': boom"), true);
});

test('main: an unreadable themes folder is reported with the folder and the error', () => {
  const notAFolder = path.join(tmp(), 'themes');
  fs.writeFileSync(notAFolder, '');
  const warnings = [];
  assert.deepEqual(main().scanThemePacks(notAFolder, (m) => warnings.push(m)), []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ENOTDIR/);
  assert.ok(warnings[0].includes(notAFolder), warnings[0]);
});

test('main: a manifest or asset that cannot be read names the pack, file and error', () => {
  const dir = tmp();
  writeFixturePack(dir);
  const warnings = [];
  assert.equal(main().readThemePackAsset(dir, 'meadow', 'nope.png', (m) => warnings.push(m)), null);
  assert.match(warnings.join('\n'), /nope\.png.*meadow.*ENOENT/s);
  fs.rmSync(path.join(dir, 'meadow', 'manifest.json'));
  warnings.length = 0;
  main().scanThemePacks(dir, (m) => warnings.push(m));
  assert.match(warnings.join('\n'), /meadow.*manifest\.json.*ENOENT/s);
});

// The IPC side lives in mainIpc.ts, which cannot be loaded outside Electron: run its
// theme-pack statements as written, with the real scan and asset readers behind them.
function mainIpcThemePacks(userData, hive) {
  const ts = require('typescript');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainIpc.ts'), 'utf8');
  const slice = (from, to) => {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `mainIpc.ts no longer holds ${from} ... ${to}`);
    return src.slice(start, end);
  };
  const code = slice('function themePackWarn', '/** Load-time steps').replace('export function', 'function')
    + slice("ipcMain.handle('themePacks:list'", '// ─── IPC: config');
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const handlers = new Map();
  const deps = { ...main(), hive, app: { getPath: () => userData }, ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) } };
  new Function(...Object.keys(deps), js)(...Object.values(deps));
  return (channel, ...args) => handlers.get(channel)({}, ...args);
}

test('main IPC: every skipped pack or asset reaches log.jsonl with the pack id and file or error', () => {
  const userData = tmp();
  const dir = main().themePacksDir(userData);
  writeFixturePack(dir);
  fs.mkdirSync(path.join(dir, 'broken'));
  const rows = [];
  const ipc = mainIpcThemePacks(userData, { enabled: () => true, appendLog: (row) => rows.push(row) });
  const logged = (pattern) => {
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const [row] = rows.splice(0);
    assert.equal(row.kind, 'theme-pack-skipped');
    assert.match(row.reason, pattern);
  };
  const { warn } = console;
  console.warn = () => {};
  try {
    assert.deepEqual(ipc('themePacks:list').map((p) => p.id), ['meadow']);
    logged(/broken.*manifest\.json.*ENOENT/s);
    assert.equal(ipc('themePacks:asset', 'meadow', 'nope.png'), null);
    logged(/nope\.png.*meadow.*ENOENT/s);
    assert.equal(ipc('themePacks:asset', 'broken', 'map.json'), null);
    logged(/map\.json.*broken.*not in the last scan/s);
  } finally {
    console.warn = warn;
  }
});

function bannerText(state) {
  const { transpile, read } = require('../test-support/open-ask-answer-harness.cjs');
  const node = (type, props) => ({ type, props });
  const deps = {
    'react/jsx-runtime': { jsx: node, jsxs: node },
    '@/store/store': { useStore: (select) => select(state) },
    '@/components/Icon': { Icon: 'Icon' },
  };
  const exports = {};
  new Function('exports', 'require', transpile(read('src/renderer/src/components/ThemePackBanner.tsx')))(exports, (name) => {
    assert.ok(name in deps, 'unstubbed dependency: ' + name);
    return deps[name];
  });
  const text = (n) => (Array.isArray(n) ? n.map(text).join('') : typeof n === 'string' ? n : n ? text(n.props.children) : '');
  return text(exports.ThemePackBanner());
}

test('the banner shows only while config still names the failed pack, and points at both logs', () => {
  const state = { themePackProblem: 'meadow', officeTheme: 'meadow', setThemePackProblem() {} };
  const shown = bannerText(state);
  assert.match(shown, /"meadow" could not be loaded, so this is the office floor/);
  assert.match(shown, /log\.jsonl/);
  assert.match(shown, /renderer\.log/);
});

test('the banner is gone once another theme is picked without pressing dismiss', () => {
  const state = { themePackProblem: 'meadow', officeTheme: 'meadow', setThemePackProblem() {} };
  assert.notEqual(bannerText(state), '');
  // Lime picks another theme without pressing dismiss: it is not the office floor now.
  assert.equal(bannerText({ ...state, officeTheme: 'brooklyn' }), '');
  assert.equal(bannerText({ ...state, officeTheme: 'office' }), '');
});

// Card 692 wiring: the start-up watcher in main.tsx, run against the real store.
const store = () => loadTs('src/renderer/src/store/store.ts').useStore;
/** Resolves when the store next holds cond(). It waits on store changes, not a timer, so a recovery that never
 *  lands leaves nothing running and the test fails as unfinished. */
function untilStore(useStore, cond) {
  return new Promise((resolve) => {
    if (cond()) return resolve();
    const off = useStore.subscribe(() => { if (cond()) { off(); resolve(); } });
  });
}
const readRepo = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

/** Forgets the packs a earlier test loaded, and the store's recovery state. */
async function resetStore(useStore) {
  unregister();
  await loader().loadInstalledThemePacks(undefined);
  useStore.setState({ officeTheme: 'office', themeRevision: 0, themePackProblem: null });
}

test('the start-up wiring: a named pack missing at first loads later, bumps the revision and the floor theme changes', () => withFakeDom(async () => {
  const useStore = store();
  await resetStore(useStore);
  const dir = tmp();
  writeFixturePack(dir);
  assert.equal(loader().packMissing('meadow'), true, 'after the reset meadow is named by nothing and missing');
  // The watcher starts while the floor is on the office theme, then Lime picks meadow.
  const stop = recovery().watchOfficeThemePacks(apiFor(dir), fakeHost(), useStore);
  try {
    assert.equal(useStore.getState().themeRevision, 0, 'a built-in theme starts nothing');
    useStore.getState().setOfficeTheme('meadow');
    // The floor's selector: getTheme(officeTheme), before the pack is registered.
    const before = registry().getTheme(useStore.getState().officeTheme);
    assert.equal(before.id, 'office');
    await untilStore(useStore, () => useStore.getState().themeRevision === 1);
    assert.equal(useStore.getState().themePackProblem, null);
    const after = registry().getTheme(useStore.getState().officeTheme);
    assert.equal(after.id, 'meadow');
    assert.notEqual(after, before, 'a new theme object is what makes the floor effects rerun');
  } finally {
    stop();
    await resetStore(useStore);
  }
}));

test('the start-up wiring: a named pack that never loads becomes the theme pack problem', () => withFakeDom(async () => {
  const useStore = store();
  await resetStore(useStore);
  const dir = tmp();
  writeFixturePack(dir);
  fs.rmSync(path.join(dir, 'meadow', 'manifest.json'));
  const stop = recovery().watchOfficeThemePacks(apiFor(dir), fakeHost(), useStore);
  try {
    useStore.getState().setOfficeTheme('meadow');
    await untilStore(useStore, () => useStore.getState().themePackProblem === 'meadow');
    assert.equal(useStore.getState().themeRevision, 0, 'nothing registered, so nothing to rebuild');
    assert.equal(registry().getTheme(useStore.getState().officeTheme).id, 'office');
  } finally {
    stop();
    await resetStore(useStore);
  }
}));

test('main.tsx calls the start-up wiring and no longer carries the watcher itself', () => {
  const src = readRepo('src/renderer/src/main.tsx');
  assert.match(src, /^import \{ watchOfficeThemePacks \} from '\.\/scene\/office\/themePackRecovery';/m);
  assert.match(src, /^\s*watchOfficeThemePacks\(window\.cth, hiveHost, useStore\);/m);
  assert.doesNotMatch(src, /watchForMissingPack|recoverThemePack/);
});

test('the floor and the desktop walkers list their theme object as an effect dependency', () => {
  const floor = readRepo('src/renderer/src/scene/office/OfficeFloor.tsx');
  assert.match(floor, /^\s*const themeConfig = useStore\(\(s\) => getTheme\(s\.officeTheme\)\);/m);
  assert.match(floor, /^\s*\}, \[officeTheme, themeConfig, glGeneration, i18n\.language\]\);/m);
  const walkers = readRepo('src/renderer/src/desktop/DesktopWalkers.tsx');
  assert.match(walkers, /^\s*const themeConfig = useStore\(\(s\) => getTheme\(s\.officeTheme\)\);/m);
  assert.match(walkers, /^\s*\}, \[officeTheme, themeConfig, scale\]\);/m);
});

test('the start-up wiring: a pack already named and missing when the watcher starts loads at once', () => withFakeDom(async () => {
  const useStore = store();
  await resetStore(useStore);
  const dir = tmp();
  writeFixturePack(dir);
  useStore.getState().setOfficeTheme('meadow');
  assert.equal(loader().packMissing('meadow'), true, 'meadow is named and not registered before the watcher starts');
  // No store change after this point: only the watcher's first check can start the recovery.
  const stop = recovery().watchOfficeThemePacks(apiFor(dir), fakeHost(), useStore);
  try {
    await untilStore(useStore, () => useStore.getState().themeRevision === 1);
    assert.equal(useStore.getState().themePackProblem, null);
    assert.equal(registry().getTheme(useStore.getState().officeTheme).id, 'meadow');
  } finally {
    stop();
    await resetStore(useStore);
  }
}));
