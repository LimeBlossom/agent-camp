'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const loadTs = require('../test-support/load-ts.cjs');
const { startPhoneServer } = loadTs('src/main/phone.ts');

function phone(extra = {}) {
  let handler;
  const oc = http.createServer, oi = os.networkInterfaces;
  const deps = { token: () => 'secret', state: () => ({ agents: [] }), tasks: () => ({ tasks: [] }), patchTask: () => true, sendToGod() {}, enqueue: () => false, roots: () => [], ...extra };
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally { http.createServer = oc; os.networkInterfaces = oi; }
  return (path, body, token = 'secret') => new Promise((resolve, reject) => {
    const req = new EventEmitter();
    Object.assign(req, { url: path, method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + token } });
    req.destroy = () => reject(new Error('destroyed'));
    let status;
    handler(req, { writeHead(c) { status = c; }, end(raw) { try { resolve({ status, body: JSON.parse(raw) }); } catch (e) { reject(e); } } });
    req.emit('data', Buffer.from(JSON.stringify(body ?? {})));
    req.emit('end');
  });
}

test('POST /api/merge-only switches the mode and /api/state reports it', async () => {
  let on = false; const calls = [];
  const req = phone({ mergeOnly: () => on, setMergeOnly: (v) => { calls.push(v); on = v; } });
  assert.equal((await req('/api/state')).body.mergeOnly, false);
  const r = await req('/api/merge-only', { on: true });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, [true]);
  assert.equal((await req('/api/state')).body.mergeOnly, true);
  await req('/api/merge-only', { on: false });
  assert.deepEqual(calls, [true, false]);
});

test('merge-only POST needs the token and a boolean', async () => {
  const calls = [];
  const req = phone({ mergeOnly: () => false, setMergeOnly: (v) => calls.push(v) });
  assert.equal((await req('/api/merge-only', { on: true }, 'bad')).status, 401);
  assert.equal((await req('/api/merge-only', { on: 'yes' })).status, 400);
  assert.deepEqual(calls, []);
});

const { boot } = require('../test-support/phone-page-mock.cjs');

const lane = (extra = {}) => ({ lane: 'ff', running: false, fraction: null, cards: 0, elapsedMin: 0, expectedMin: null, queue: [], ...extra });
const state = (extra = {}) => ({ live: true, asks: [], board: [], agents: [], ...extra });
const chipButton = (p) => p.main.all((n) => n.tagName === 'BUTTON' && n.className === 'mochip')[0];

{
  const tab = 'tasks';
  test('phone page (' + tab + ' tab) shows merge-only off with a Turn on button that POSTs on:true', async () => {
    const p = await boot([state({ mergeOnly: false, mergeProgress: [] })]);
    p.tab(tab);
    assert.match(p.main.textContent, /merge-only off/);
    assert.doesNotMatch(p.main.textContent, /queue drained/);
    const btn = chipButton(p);
    assert.equal(btn.textContent, 'Turn on');
    assert.equal(btn.attrs['aria-label'], 'Turn merge-only on');
    btn.onclick();
    assert.deepEqual(p.posts, [{ url: '/api/merge-only', body: { on: true } }]);
  });
}

test('phone page shows merge-only on with a Turn off button that POSTs on:false', async () => {
  const p = await boot([state({ mergeOnly: true, mergeProgress: [lane({ running: true })] })]);
  p.tab('tasks');
  assert.match(p.main.textContent, /merge-only on/);
  assert.ok(p.main.all((n) => n.className === 'mochip on').length);
  const btn = chipButton(p);
  assert.equal(btn.textContent, 'Turn off');
  btn.onclick();
  assert.deepEqual(p.posts, [{ url: '/api/merge-only', body: { on: false } }]);
});

test('drained line shows only when merge-only is on and every lane is idle with an empty queue', async () => {
  const drained = (p) => { p.tab('tasks'); return /queue drained, new work paused/.test(p.main.textContent); };
  assert.ok(drained(await boot([state({ mergeOnly: true, mergeProgress: [lane(), lane()] })])));
  assert.ok(drained(await boot([state({ mergeOnly: true, mergeProgress: [] })])));
  assert.ok(!drained(await boot([state({ mergeOnly: true, mergeProgress: [lane({ running: true })] })])));
  assert.ok(!drained(await boot([state({ mergeOnly: true, mergeProgress: [lane({ queue: [{ id: 'a' }] })] })])));
  assert.ok(!drained(await boot([state({ mergeOnly: false, mergeProgress: [lane()] })])));
});

test('the real setMergeOnlyByLime writes config, logs by lime, and the mirror stays in step', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const Module = require('node:module');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-only-'));
  const load = Module._load;
  const noop = new Proxy(function () {}, { get: () => noop, apply: () => undefined });
  Module._load = function (req, ...rest) {
    if (req !== 'electron') return load.call(this, req, ...rest);
    return new Proxy({}, { get: (_t, k) => (k === 'app' ? { getPath: () => dir, isPackaged: false } : noop) });
  };
  try {
    const pool = loadTs('src/main/mainPool.ts');
    const boot = loadTs('src/main/mainBoot.ts');
    const logged = [];
    const saved = { hive: boot.hive, todoNudger: boot.todoNudger };
    boot.hive = { root: () => null, appendLog: (e) => { logged.push(e); } };
    boot.todoNudger = { cardsChanged() {} };
    try {
      assert.equal(pool.mergeOnlyOn(), false);
      pool.setMergeOnlyByLime(true);
      assert.equal(pool.mergeOnlyOn(), true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).mergeOnly, true);
      pool.setMergeOnlyByLime(false);
      assert.equal(pool.mergeOnlyOn(), false);
    } finally { Object.assign(boot, saved); }
    assert.deepEqual(logged.filter((e) => e.kind === 'merge-only'), [{ kind: 'merge-only', on: true, by: 'lime' }, { kind: 'merge-only', on: false, by: 'lime' }]);
  } finally { Module._load = load; fs.rmSync(dir, { recursive: true, force: true }); }
});
