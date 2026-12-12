'use strict';

// card 2340: Camp captures its own phone page (phone and desktop widths) to PNG in-process, so
// agents need no browser and never see Lime's token.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const shared = loadTs('src/shared/pageCapture.ts');
const { capturePage, CAPTURE_PARTITION_PREFIX } = loadTs('src/main/pageCapture.ts');
const { CAMP_MCP_TOOLS, handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = '5ec7e7a0b1c2d3e4f5a6b7c8d9e0f1a2';
const PAGE_URL = 'http://localhost:7788';

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A real (solid grey) PNG of this size. */
function png(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((width + 1) * height, 0x80);
  for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function image(width, height) {
  return { getSize: () => ({ width, height }), resize: (s) => image(s.width, s.height), toPNG: () => png(width, height) };
}

function rig(t, { load, scale = 1 } = {}) {
  const hiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'page-capture-2340-'));
  t.after(() => rmTree(hiveRoot));
  const opened = [];
  const logs = [];
  const deps = {
    pageUrl: () => PAGE_URL,
    token: () => TOKEN,
    hiveRoot,
    log: (l) => logs.push(l),
    sleep: async () => {},
    openWindow: (opts) => {
      const w = { opts, urls: [], disposed: false };
      opened.push(w);
      return {
        loadURL: async (url) => { w.urls.push(url); if (load) await load(url); },
        stateLoaded: Promise.resolve(),
        capture: async () => image(opts.width * scale, opts.height * scale),
        dispose: async () => { w.disposed = true; },
      };
    },
  };
  return { deps, opened, logs, hiveRoot };
}

function req(body) {
  const c = shared.validateCapturePageRequest(body);
  assert.equal(c.ok, true, c.error);
  return c.request;
}

test('requests default to the view size and accept ASK ME / Tasks as routes', () => {
  assert.deepEqual(req({ view: 'phone', route: 'ASK ME' }), { view: 'phone', route: 'ask', width: 390, height: 844, uiState: {} });
  assert.deepEqual(req({ view: 'desktop', route: 'Tasks' }), { view: 'desktop', route: 'tasks', width: 1440, height: 900, uiState: {} });
  assert.equal(shared.validateCapturePageRequest({ view: 'tablet' }).ok, false);
  assert.equal(shared.validateCapturePageRequest({ route: 'settings' }).ok, false);
  assert.equal(shared.validateCapturePageRequest({ width: 10 }).ok, false);
  assert.equal(shared.validateCapturePageRequest({ uiState: { token: 'x' } }).ok, false, 'only URL-read UI keys are accepted');
});

test('capture writes a non-empty PNG of the requested size under the hive', async (t) => {
  for (const [body, scale] of [[{ view: 'phone', route: 'ask' }, 1], [{ view: 'desktop', route: 'tasks', width: 1280, height: 800 }, 2]]) {
    const { deps, opened, hiveRoot } = rig(t, { scale });
    const r = await capturePage(req(body), deps);
    assert.equal(r.ok, true, r.error);
    const { width, height } = req(body);
    assert.equal(path.dirname(r.path), path.join(hiveRoot, 'captures'));
    const bytes = fs.readFileSync(r.path);
    assert.ok(bytes.length > 0 && r.bytes === bytes.length);
    assert.deepEqual(shared.pngSize(bytes), { width, height }, 'a HiDPI capture is scaled back to the asked size');
    assert.deepEqual([opened[0].opts.width, opened[0].opts.height], [width, height]);
    assert.equal(opened[0].disposed, true);
  }
});

test('a waiting filter reaches the page URL and the file name', async (t) => {
  const { deps, opened } = rig(t);
  const r = await capturePage(req({ view: 'phone', route: 'tasks', uiState: { waiting: 'lime' } }), deps);
  assert.equal(r.ok, true, r.error);
  assert.equal(new URL(opened[0].urls[0]).searchParams.get('waiting'), 'lime');
  assert.ok(path.basename(r.path).includes('waiting-lime'));
});

test('the token is never in the result, the log or the file name, and only in the in-process URL fragment', async (t) => {
  const { deps, opened, logs } = rig(t);
  const r = await capturePage(req({ view: 'phone', route: 'ask', uiState: { askSort: 'oldest' } }), deps);
  assert.equal(r.ok, true, r.error);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  assert.ok(!path.basename(r.path).includes(TOKEN));
  assert.ok(logs.length > 0 && logs.every((l) => !l.includes(TOKEN)));
  const url = new URL(opened[0].urls[0]);
  assert.equal(url.hash, '#' + TOKEN);
  assert.equal(url.searchParams.get('askSort'), 'oldest');
  assert.ok(!url.search.includes(TOKEN));

  const failing = rig(t, { load: async (u) => { throw new Error('ERR_CONNECTION_REFUSED (-102) loading ' + u); } });
  const bad = await capturePage(req({ view: 'phone' }), failing.deps);
  assert.equal(bad.ok, false);
  assert.ok(!bad.error.includes(TOKEN) && bad.error.includes('[token]'));
  assert.ok(failing.logs.every((l) => !l.includes(TOKEN)));
  assert.equal(failing.opened[0].disposed, true);
});

test("Lime's stored sort is untouched: UI state rides the URL on a throwaway in-memory session", async (t) => {
  const { deps, opened } = rig(t);
  await capturePage(req({ view: 'phone', route: 'ask', uiState: { askSort: 'oldest' } }), deps);
  await capturePage(req({ view: 'phone', route: 'ask' }), deps);
  const parts = opened.map((w) => w.opts.partition);
  for (const p of parts) {
    assert.ok(p.startsWith(CAPTURE_PARTITION_PREFIX), p);
    assert.ok(!p.startsWith('persist:'), 'an in-memory partition, so nothing outlives the capture');
  }
  assert.notEqual(parts[0], parts[1], 'each capture starts from empty storage, so one capture cannot seed the next');
  assert.ok(opened.every((w) => w.disposed));
  assert.equal(new URL(opened[1].urls[0]).searchParams.get('askSort'), null);
});

test('capture_page camp tool queues a capture-page act that the tool waits on', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-capture-tool-'));
  t.after(() => rmTree(root));
  assert.ok(CAMP_MCP_TOOLS.some((x) => x.name === 'capture_page'));
  const outboxDir = path.join(root, 'outbox');
  const res = handleCampMcpCall('capture_page', { view: 'desktop', route: 'Tasks' }, { hiveRoot: root, agentId: 'chief', outboxDir });
  assert.notEqual(res.isError, true, res.content[0].text);
  const [msg] = fs.readdirSync(outboxDir).map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8')));
  assert.equal(msg.act, 'capture-page');
  assert.match(msg.receiptId, /^edit-/);
  assert.deepEqual(msg.body, { view: 'desktop', route: 'tasks', width: 1440, height: 900, uiState: {} });
  const bad = handleCampMcpCall('capture_page', { view: 'tv' }, { hiveRoot: root, agentId: 'chief', outboxDir });
  assert.equal(bad.isError, true);
});

test('a worker capture-page act is captured and answered by mail with the path', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'page-capture-route-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'boss', name: 'Pikachu', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker', name: 'Bulbasaur', provider: 'claude', cwd: home });
  const seen = [];
  hive.setCapturePageHook(async (r) => { seen.push(r); return { ok: true, path: '/hive/captures/x.png', width: r.width, height: r.height, bytes: 42, view: r.view, route: r.route }; });
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'agents', 'worker', 'outbox', '1-cap.json'), JSON.stringify({ to: 'harness', act: 'capture-page', body: { view: 'phone', route: 'ask', uiState: { askSort: 'oldest' } } }));
  hive.routeOnce();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen, [{ view: 'phone', route: 'ask', width: 390, height: 844, uiState: { askSort: 'oldest' } }]);
  const inbox = path.join(root, 'agents', 'worker', 'inbox');
  const mails = fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
  assert.ok(mails.some((m) => String(m.body).includes('/hive/captures/x.png')), JSON.stringify(mails));
  hive.flushWritesSync();
});

test('capture_page waits longer than the worst-case capture (every timed stage at its budget)', () => {
  const { CAPTURE_LOAD_TIMEOUT_MS, CAPTURE_SETTLE_MS, CAPTURE_WAIT_MS } = loadTs('src/main/pageCapture.ts');
  const worstCase = 3 * CAPTURE_LOAD_TIMEOUT_MS + CAPTURE_SETTLE_MS;
  assert.ok(CAPTURE_WAIT_MS > worstCase, `wait ${CAPTURE_WAIT_MS} ms must exceed worst case ${worstCase} ms`);
});

test('a capture that times out aborts its render signal, so the poll stops with the capture', async (t) => {
  const { deps } = rig(t);
  let seenSignal = null;
  deps.loadTimeoutMs = 50;
  deps.openWindow = () => ({
    loadURL: async () => {},
    stateLoaded: Promise.resolve(),
    capture: (signal) => {
      seenSignal = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))));
    },
    dispose: async () => {},
  });
  const r = await capturePage(req({ view: 'phone', route: 'ask' }), deps);
  assert.equal(r.ok, false);
  assert.match(r.error, /the page rendering took longer than 50 ms/);
  assert.equal(seenSignal.aborted, true, 'the render poll is told to stop when the capture ends');
});

// loadTs caches the module, so its BrowserWindow is bound to whichever fake was installed first: one shared registry.
const fakeElectronState = { wins: [] };
function fakeElectron(t) {
  const electron = require.resolve('electron');
  const prior = require.cache[electron];
  const state = fakeElectronState;
  state.wins = [];
  class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.destroyed = false;
      this.executeCalls = 0;
      this.webContents = {
        executeJavaScript: () => {
          this.executeCalls++;
          if (this.destroyed) throw new TypeError('Object has been destroyed');
          return Promise.resolve(false);
        },
        invalidate() {},
        on() {},
        off() {},
        capturePage: async () => image(10, 10),
        setWindowOpenHandler() {},
      };
      state.wins.push(this);
    }
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const session = { fromPartition: () => ({ webRequest: { onCompleted() {} }, clearStorageData: async () => {} }) };
  require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { BrowserWindow: FakeBrowserWindow, session } };
  t.after(() => { if (prior) require.cache[electron] = prior; else delete require.cache[electron]; });
  return state;
}

test('a destroyed capture window rejects cleanly instead of throwing a sync error from the render poll', async (t) => {
  const state = fakeElectron(t);
  const { openCaptureWindow } = loadTs('src/main/pageCaptureWindow.ts');
  const w = openCaptureWindow({ width: 390, height: 844, partition: 'capture-test-destroyed' });
  state.wins[0].destroy();
  await assert.rejects(w.capture(new AbortController().signal), /cancelled or its window closed/);
  assert.equal(state.wins[0].executeCalls, 0, 'a destroyed window is never asked to run the render check');
});

test('aborting a capture stops its render poll; no executeJavaScript after the abort', async (t) => {
  const state = fakeElectron(t);
  const { openCaptureWindow } = loadTs('src/main/pageCaptureWindow.ts');
  const w = openCaptureWindow({ width: 390, height: 844, partition: 'capture-test-abort' });
  const ac = new AbortController();
  const pending = w.capture(ac.signal);
  await sleep(250);
  ac.abort();
  await assert.rejects(pending, /cancelled or its window closed/);
  const atAbort = state.wins[0].executeCalls;
  assert.ok(atAbort > 0, 'the poll ran before the abort');
  await sleep(300);
  assert.equal(state.wins[0].executeCalls, atAbort, 'the poll stopped at the abort');
});

test('simultaneous capture-page acts never hold more than the cap of windows open', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'page-capture-cap-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'boss', name: 'Pikachu', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker', name: 'Bulbasaur', provider: 'claude', cwd: home });
  let open = 0, peak = 0, done = 0;
  hive.setCapturePageHook(async (r) => {
    open++; peak = Math.max(peak, open);
    await new Promise((res) => setTimeout(res, 15));
    open--; done++;
    return { ok: true, path: '/hive/captures/x.png', width: r.width, height: r.height, bytes: 1, view: r.view, route: r.route };
  });
  const outbox = path.join(home, 'hive', 'agents', 'worker', 'outbox');
  const N = 7;
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(outbox, `${i}-cap.json`), JSON.stringify({ to: 'harness', act: 'capture-page', body: { view: 'phone', route: 'ask' } }));
  hive.routeOnce();
  for (let i = 0; i < 200 && done < N; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(done, N);
  assert.equal(peak, shared.CAPTURE_MAX_CONCURRENT);
  hive.flushWritesSync();
});
