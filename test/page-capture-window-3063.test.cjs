'use strict';

// card 3063 (finding 4c64218af#4): pageCaptureWindow.ts, the awaited capture_page path and hook-failure routing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

// A fake electron: one session and one BrowserWindow whose webContents the test drives.
const made = { sessions: [], windows: [] };
class FakeWebContents {
  constructor() { this.rendered = false; this.handlers = {}; this.invalidated = 0; this.polls = 0; this.captured = 0; }
  executeJavaScript(js) { this.polls++; this.lastJs = js; return Promise.resolve(this.rendered); }
  on(ev, fn) { this.handlers[ev] = fn; }
  off(ev, fn) { if (this.handlers[ev] === fn) delete this.handlers[ev]; }
  invalidate() { this.invalidated++; setImmediate(() => this.handlers.paint && this.handlers.paint()); }
  capturePage() { this.captured++; return Promise.resolve({ marker: 'frame' }); }
  setWindowOpenHandler(fn) { this.openHandler = fn; }
  loadedUrl(url) { this.url = url; }
}
class FakeWindow {
  constructor(opts) { this.opts = opts; this.webContents = new FakeWebContents(); this.destroyed = false; made.windows.push(this); }
  loadURL(url) { this.webContents.loadedUrl(url); return Promise.resolve(); }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
}
const fakeSession = (partition, opts) => {
  const s = {
    partition, opts, cleared: 0, filter: undefined, listener: undefined,
    webRequest: { onCompleted: (f, l) => { s.filter = f; s.listener = l; } },
    clearStorageData: () => { s.cleared++; return Promise.resolve(); },
  };
  made.sessions.push(s);
  return s;
};
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { BrowserWindow: FakeWindow, session: { fromPartition: fakeSession } } };

const { openCaptureWindow } = loadTs('src/main/pageCaptureWindow.ts');
const { handleCampMcpCallAwaited } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

test('the window is hidden, offscreen, sandboxed, on an in-memory session, and refuses popups', () => {
  const w = openCaptureWindow({ width: 390, height: 844, partition: 'capture-x' });
  const win = made.windows.at(-1);
  const ses = made.sessions.at(-1);
  assert.equal(ses.partition, 'capture-x');
  assert.equal(ses.opts.cache, false);
  assert.equal(win.opts.show, false);
  assert.equal(win.opts.width, 390);
  assert.equal(win.opts.height, 844);
  assert.equal(win.opts.useContentSize, true);
  assert.deepEqual(
    [win.opts.webPreferences.offscreen, win.opts.webPreferences.sandbox, win.opts.webPreferences.contextIsolation, win.opts.webPreferences.nodeIntegration, win.opts.webPreferences.session === ses],
    [true, true, true, false, true]);
  assert.deepEqual(win.webContents.openHandler(), { action: 'deny' });
  assert.ok(w);
});

test('stateLoaded resolves only on a 200 for /api/state', async () => {
  const w = openCaptureWindow({ width: 100, height: 100, partition: 'capture-y' });
  const ses = made.sessions.at(-1);
  assert.deepEqual(ses.filter.urls, ['*://*/api/state*']);
  let done = false;
  w.stateLoaded.then(() => { done = true; });
  ses.listener({ statusCode: 500 });
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false, 'a failed state request does not count');
  ses.listener({ statusCode: 200 });
  await new Promise((r) => setImmediate(r));
  assert.equal(done, true);
});

test('capture waits for the page render, then forces a fresh paint before taking the frame', async () => {
  const w = openCaptureWindow({ width: 100, height: 100, partition: 'capture-z' });
  const wc = made.windows.at(-1).webContents;
  const p = w.capture();
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(wc.polls >= 2, 'polls the page until it has rendered');
  assert.equal(wc.captured, 0, 'no frame is taken before the page rendered');
  assert.equal(wc.invalidated, 0);
  wc.rendered = true;
  const img = await p;
  assert.deepEqual(img, { marker: 'frame' });
  assert.equal(wc.invalidated, 1);
  assert.equal(wc.captured, 1);
  assert.equal(wc.handlers.paint, undefined, 'the paint listener is removed');
  assert.match(wc.lastJs, /nav button\.on/);
});

test('capture does not hang when the window is destroyed before it rendered', async () => {
  const w = openCaptureWindow({ width: 100, height: 100, partition: 'capture-d' });
  const win = made.windows.at(-1);
  const p = w.capture();
  win.destroyed = true;
  await assert.rejects(p, /cancelled or its window closed/);
  assert.equal(win.webContents.captured, 0);
});

test('dispose destroys the window, drops the listener and clears the session storage', async () => {
  const w = openCaptureWindow({ width: 100, height: 100, partition: 'capture-e' });
  const win = made.windows.at(-1);
  const ses = made.sessions.at(-1);
  await w.dispose();
  assert.equal(win.destroyed, true);
  assert.equal(ses.filter, null);
  assert.equal(ses.cleared, 1);
  await w.dispose();
  assert.equal(ses.cleared, 2, 'a second dispose on a destroyed window still resolves');
});

// ---- the awaited capture_page tool

function awaitedRig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-capture-await-'));
  t.after(() => rmTree(root));
  const outbox = path.join(root, 'agents', 'boss', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  return { root, outbox, ctx: { hiveRoot: root, agentId: 'boss', outboxDir: outbox } };
}
function harness(r, answer, seen) {
  const iv = setInterval(() => {
    for (const f of fs.readdirSync(r.outbox).filter((x) => x.endsWith('.json'))) {
      const p = JSON.parse(fs.readFileSync(path.join(r.outbox, f), 'utf8'));
      fs.unlinkSync(path.join(r.outbox, f));
      if (seen) seen.push(p);
      if (answer) fs.writeFileSync(path.join(r.outbox, '.receipts', `${p.receiptId}.json`), JSON.stringify({ receiptId: p.receiptId, act: p.act, ...answer(p) }));
    }
  }, 5);
  return iv;
}

test('capture_page returns the PNG path and size once the harness answers', async (t) => {
  const r = awaitedRig(t);
  const seen = [];
  const iv = harness(r, () => ({ outcome: 'applied', applied: { path: '/hive/captures/a.png', width: 390, height: 844, bytes: 7 }, note: 'capture-page: /hive/captures/a.png' }), seen);
  t.after(() => clearInterval(iv));
  const res = await handleCampMcpCallAwaited('capture_page', { view: 'phone', route: 'ask' }, r.ctx, { timeoutMs: 2000, pollMs: 5 });
  assert.ok(!res.isError, res.content[0].text);
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.ok, true);
  assert.deepEqual(out.applied, { path: '/hive/captures/a.png', width: 390, height: 844, bytes: 7 });
  assert.equal(seen[0].act, 'capture-page');
});

test('a refused capture comes back as an error with the reason', async (t) => {
  const r = awaitedRig(t);
  const iv = harness(r, () => ({ outcome: 'refused', reason: 'capture-page failed (page did not load)' }));
  t.after(() => clearInterval(iv));
  const res = await handleCampMcpCallAwaited('capture_page', { view: 'desktop' }, r.ctx, { timeoutMs: 2000, pollMs: 5 });
  assert.equal(res.isError, true);
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.ok, false);
  assert.equal(out.tool, 'capture_page');
  assert.match(out.reason, /page did not load/);
});

test('an unanswered capture_page withdraws its queued act and says not applied', async (t) => {
  const r = awaitedRig(t);
  const res = await handleCampMcpCallAwaited('capture_page', { view: 'phone' }, r.ctx, { timeoutMs: 40, graceMs: 20, pollMs: 5 });
  assert.equal(res.isError, true);
  assert.match(JSON.parse(res.content[0].text).reason, /not applied/);
  assert.deepEqual(fs.readdirSync(r.outbox).filter((x) => x.endsWith('.json')), [], 'the queued act is withdrawn');
});

test('an invalid capture_page request is refused before anything is queued', async (t) => {
  const r = awaitedRig(t);
  const seen = [];
  const iv = harness(r, null, seen);
  t.after(() => clearInterval(iv));
  const started = Date.now();
  const res = await handleCampMcpCallAwaited('capture_page', { view: 'tv' }, r.ctx, { timeoutMs: 3000, graceMs: 3000, pollMs: 5 });
  const elapsed = Date.now() - started;
  assert.equal(res.isError, true);
  const text = res.content[0].text;
  assert.match(text, /view must be one of/, 'refused by validation, not by timeout');
  assert.doesNotMatch(text, /not applied/, 'not the timeout path');
  assert.ok(elapsed < 1000, `refused immediately, took ${elapsed}ms`);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(seen, [], 'nothing was ever queued');
  assert.deepEqual(fs.readdirSync(r.outbox).filter((x) => x.endsWith('.json')), []);
});

// ---- hook-failure routing in hive.ts

async function routeRig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'page-capture-hook-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'boss', name: 'Pikachu', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker', name: 'Bulbasaur', provider: 'claude', cwd: home });
  const root = path.join(home, 'hive');
  const send = (body, extra = {}) => fs.writeFileSync(path.join(root, 'agents', 'worker', 'outbox', `${Math.random()}-cap.json`), JSON.stringify({ to: 'harness', act: 'capture-page', body, ...extra }));
  const mails = () => {
    const inbox = path.join(root, 'agents', 'worker', 'inbox');
    return fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
  };
  const logRows = () => logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.kind === 'capture-page');
  // The capture chain is promise-only (the test hooks do no I/O), so one macrotask turn lets every
  // microtask finish; then the queued log appends are flushed to disk. No clock involved.
  const settle = async () => { hive.routeOnce(); await new Promise((r) => setImmediate(r)); hive.flushWritesSync(); };
  t.after(() => hive.flushWritesSync());
  return { hive, root, send, mails, logRows, settle };
}

test('a hook that throws answers the sender by mail "capture-page failed" and logs the failure', async (t) => {
  const r = await routeRig(t);
  r.hive.setCapturePageHook(async () => { throw new Error('window crashed'); });
  r.send({ view: 'phone', route: 'ask' });
  await r.settle();
  const m = r.mails().find((x) => /capture-page failed/.test(x.subject));
  assert.ok(m, JSON.stringify(r.mails()));
  assert.match(m.body, /window crashed/);
  const row = r.logRows().find((x) => x.ok === false);
  assert.equal(row.reason, 'window crashed');
  assert.equal(row.from, 'worker');
});

test('a hook returning ok:false is routed as a failure, not a success', async (t) => {
  const r = await routeRig(t);
  r.hive.setCapturePageHook(async () => ({ ok: false, error: 'the hive is not enabled' }));
  r.send({ view: 'desktop', route: 'tasks' });
  await r.settle();
  assert.ok(r.mails().some((x) => /capture-page failed/.test(x.subject) && /not enabled/.test(x.body)));
  assert.ok(r.logRows().every((x) => x.ok === false));
});

test('no hook installed refuses with "unavailable in this Camp"', async (t) => {
  const r = await routeRig(t);
  r.send({ view: 'phone' });
  await r.settle();
  assert.ok(r.mails().some((x) => /capture-page refused/.test(x.subject) && /unavailable in this Camp/.test(x.body)));
});

test('an invalid body is refused without calling the hook', async (t) => {
  const r = await routeRig(t);
  let called = 0;
  r.hive.setCapturePageHook(async () => { called++; return { ok: true }; });
  r.send({ view: 'tablet' });
  await r.settle();
  assert.equal(called, 0);
  assert.ok(r.mails().some((x) => /capture-page refused/.test(x.subject)));
  assert.equal(r.logRows()[0].ok, false);
});

test('a failure for a camp tool call (receiptId) is a receipt, not a mail', async (t) => {
  const r = await routeRig(t);
  r.hive.setCapturePageHook(async () => { throw new Error('boom'); });
  r.send({ view: 'phone' }, { receiptId: 'edit-1' });
  await r.settle();
  const receipt = path.join(r.root, 'agents', 'worker', 'outbox', '.receipts', 'edit-1.json');
  assert.ok(fs.existsSync(receipt));
  const body = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.notEqual(body.outcome, 'applied');
  assert.match(body.reason, /capture-page failed.*boom/);
  assert.ok(!r.mails().some((x) => /capture-page failed/.test(x.subject)), 'no mail on top of the receipt');
});
