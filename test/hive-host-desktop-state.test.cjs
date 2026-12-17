'use strict';
// Card task-20261216034839-915: in host mode the phone's /api/state needs the primary window's published slice, and the
// phone's send-to-agent must reach the primary's desktop:enqueue. The publish lands in Electron main; the hive host
// (which runs ensurePhoneServer) is a different process, so main forwards the slice and the host asks main to enqueue.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const loadTs = require('../test-support/load-ts.cjs');

const defaultSession = {};
const handlers = { on: new Map(), handle: new Map() };
const fakeElectron = {
  app: { commandLine: { appendSwitch() {} } }, BrowserWindow: class {}, screen: {}, session: { defaultSession },
  ipcMain: { on: (ch, fn) => handlers.on.set(ch, fn), handle: (ch, fn) => handlers.handle.set(ch, fn) },
};
const realLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? fakeElectron : realLoad.call(this, req, ...rest); };
const desktop = loadTs('src/main/desktop.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');
const { createHostRuntime } = loadTs('src/main/hostRuntime.ts');

const SLICE = { agents: [{ id: 'a1', name: 'Pikachu', status: 'idle' }] };
const phoneDeps = () => ({ state: () => desktop.publishedState(), tasks: () => [], enqueue: desktop.enqueueToPrimary });

test('main: an accepted publish is announced for the host, a foreign session is not', () => {
  desktop.registerDesktopMode({ rendererUrl: undefined });
  const seen = [];
  desktop.onDesktopPublish((s) => seen.push(s));
  const primary = { session: defaultSession, isDestroyed: () => false, send() {} };
  handlers.on.get('desktop:publish')({ sender: { session: {} } }, { agents: [] });
  assert.deepEqual(seen, []);
  handlers.on.get('desktop:publish')({ sender: primary }, SLICE);
  assert.deepEqual(seen, [SLICE]);
});

test('host runtime hands a desktop-state message to its hook', () => {
  const got = [];
  let cb;
  createHostRuntime({ postMessage() {}, onMessage: (f) => { cb = f; } }, { onDesktopState: (s) => got.push(s) });
  cb({ t: 'desktop-state', state: SLICE });
  assert.deepEqual(got, [SLICE]);
});

test('host: the forwarded slice makes the phone snapshot live; an enqueue goes to main and its answer comes back', async () => {
  // Before: the host never saw a publish.
  desktop.setPublishedStateFromMain(null);
  assert.equal(phoneSnapshot(phoneDeps(), 'b').live, false);
  desktop.setPublishedStateFromMain(SLICE);
  const snap = phoneSnapshot(phoneDeps(), 'b');
  assert.equal(snap.live, true);
  assert.deepEqual(snap.agents.map((a) => a.id), ['a1']);

  const asked = [];
  desktop.bindHostDesktop(async (agentId, text) => { asked.push([agentId, text]); return agentId === 'a1'; });
  assert.equal(await desktop.enqueueToPrimary('a1', 'hi'), true);
  assert.equal(await desktop.enqueueToPrimary('zz', 'hi'), false);
  assert.deepEqual(asked, [['a1', 'hi'], ['zz', 'hi']]);
});

const seam = loadTs('src/main/hostDesktopSeam.ts');
const http = require('node:http');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { startPhoneServer } = loadTs('src/main/phone.ts');

test('host seam: init state seeds the host and the real rpc binding reaches main; a later slice replaces it', async () => {
  const rpcs = [];
  const s = seam.createHostDesktopSeam(async (id, text) => { rpcs.push([id, text]); return id === 'a1'; });
  s.seed(SLICE); // init arrives before the desktop module has loaded
  const fake = { state: 'unset', enq: null, bindHostDesktop(f) { this.enq = f; }, setPublishedStateFromMain(x) { this.state = x; } };
  s.attach(fake);
  assert.equal(fake.state, SLICE);
  assert.equal(await fake.enq('a1', 'hi'), true);
  assert.equal(await fake.enq('zz', 'hi'), false);
  assert.deepEqual(rpcs, [['a1', 'hi'], ['zz', 'hi']]);
  const next = { agents: [] };
  s.seed(next);
  assert.equal(fake.state, next);
  s.seed(undefined);
  assert.equal(fake.state, null);
});

test('main seam: init carries desktopState, publishes are forwarded, enqueue rpc answers a strict boolean from a sync or async enqueue', async () => {
  assert.deepEqual(seam.withDesktopState({ v: 1 }, SLICE), { v: 1, desktopState: SLICE });
  let fn; const posted = [];
  seam.forwardDesktopPublishes((f) => { fn = f; }, (m) => posted.push(m));
  fn(SLICE);
  assert.deepEqual(posted, [{ t: 'desktop-state', state: SLICE }]);
  assert.equal(await seam.desktopEnqueueRpc(() => true, ['a', 't']), true);
  assert.equal(await seam.desktopEnqueueRpc(async () => true, ['a', 't']), true);
  assert.equal(await seam.desktopEnqueueRpc(() => false, ['a', 't']), false);
  assert.equal(await seam.desktopEnqueueRpc(() => 'yes', ['a', 't']), false);
  // main's real enqueueToPrimary publishes desktop:enqueue to the primary and is false without one
  const sent = [];
  const primary = { session: defaultSession, isDestroyed: () => false, send: (ch, p) => sent.push([ch, p]) };
  desktop.bindHostDesktop(null);
  desktop.registerDesktopMode({ rendererUrl: undefined });
  handlers.on.get('desktop:publish')({ sender: { ...primary, isDestroyed: () => true } }, SLICE);
  assert.equal(await seam.desktopEnqueueRpc(desktop.enqueueToPrimary, ['a1', 'yo']), false);
  handlers.on.get('desktop:publish')({ sender: primary }, SLICE);
  assert.equal(await seam.desktopEnqueueRpc(desktop.enqueueToPrimary, ['a1', 'yo']), true);
  assert.deepEqual(sent, [['desktop:enqueue', { agentId: 'a1', text: 'yo' }]]);
});

test('phone /api/message answers ok:false when an async enqueue resolves false', async () => {
  let handler;
  const results = [false, true]; 
  const deps = { token: () => 't', state: () => ({ agents: [] }), tasks: () => ({ tasks: [] }), patchTask: () => true, sendToGod() {}, roots: () => [],
    enqueue: async () => results.shift() };
  const oc = http.createServer, oi = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally { http.createServer = oc; os.networkInterfaces = oi; }
  const post = (body) => new Promise((resolve) => {
    const r = new EventEmitter();
    Object.assign(r, { url: '/api/message', method: 'POST', headers: { authorization: 'Bearer t' } });
    let raw = '';
    const res = { writeHead() {}, setHeader() {}, write(c) { raw += c; }, end(c) { if (c) raw += c; resolve(JSON.parse(raw)); } };
    handler(r, res);
    setImmediate(() => { r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end'); });
  });
  assert.equal((await post({ agentId: 'a1', text: 'hi' })).ok, false);
  assert.equal((await post({ agentId: 'a1', text: 'hi' })).ok, true);
});
