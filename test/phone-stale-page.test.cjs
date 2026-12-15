'use strict';

// A phone page loaded before a Camp restart must notice the new build and reload once.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');
const loadTs = require('../test-support/load-ts.cjs');

const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');

const Q = '**Paste the key.**';
const tasks = [{ id: 'pilot', title: 'Pilot', status: 'blocked', assignee: 'w', humanQA: [{ q: Q, askedAt: '2026-12-01T00:00:00Z', secret: 'apikey:anthropic' }] }];

function phone(buildId) {
  let handler;
  const deps = {
    token: () => 'tok', state: () => ({ agents: [] }), tasks: () => ({ tasks }), patchTask: () => true,
    sendToGod() {}, enqueue: () => true, roots: () => [], ...(buildId ? { buildId: () => buildId } : {}),
  };
  const oc = http.createServer, oi = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally { http.createServer = oc; os.networkInterfaces = oi; }
  return (p, body) => new Promise((resolve, reject) => {
    const req = new EventEmitter();
    Object.assign(req, { url: p, method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer tok' } });
    req.destroy = () => reject(new Error('destroyed'));
    let status;
    handler(req, { writeHead(c) { status = c; }, setHeader() {}, end(raw) { resolve({ status, raw: String(raw) }); } });
    req.emit('data', Buffer.from(JSON.stringify(body ?? {})));
    req.emit('end');
  });
}

/** Runs the served page's script against a stub DOM; returns a reload counter and the stamp text. */
async function runPage(html, stateBuild, session = {}, dom = {}) {
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  let reloads = 0, stubError = null;
  const seen = [];
  const stamp = { set textContent(v) { seen.push(v); }, get textContent() { return ''; } };
  const node = () => new Proxy(function () {}, { get: (t, k) => (k === 'textContent' ? '' : node()), apply: () => node(), set: () => true });
  const doc = { getElementById: (id) => (id === 'stamp' ? stamp : node()), createElement: node, querySelectorAll: (sel) => (/textarea/.test(sel) ? dom.textareas || [] : []), activeElement: dom.active || null, addEventListener() {}, hidden: false, body: node() };
  const ctx = {
    document: doc, window: { scrollTo() {}, addEventListener() {} }, history: { replaceState() {} },
    location: { hash: '#tok', pathname: '/', search: '', reload: () => { reloads++; } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: (k) => session[k] ?? null, setItem: (k, v) => { session[k] = v; } },
    fetch: async () => ({ status: 200, json: async () => ({ build: stateBuild, agents: [], asks: [], results: [], board: [], backlog: [], dormant: [], live: true }) }),
    setInterval: () => {}, setTimeout: () => {}, console, Date, JSON, Object, Array, Math, parseInt, isNaN, String, Number, Error, Promise, RegExp, Intl,
  };
  vm.createContext(ctx);
  try { vm.runInContext(script, ctx); } catch (e) { stubError = e; }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The poll must have reached the build check, or a no-reload assertion proves nothing.
  const polled = seen.some((t) => /^updated/.test(t));
  assert.ok(polled, 'page never completed a poll: ' + (stubError && stubError.message));
  return { reloads, stamp: seen.join('|'), session };
}

test('the page and /api/state carry the same build id', async () => {
  const req = phone('build-A');
  const page = (await req('/')).raw;
  assert.ok(page.includes("var BUILD = 'build-A'"));
  assert.equal(JSON.parse((await req('/api/state')).raw).build, 'build-A');
});

test('a restarted server serves a different build id by default', async () => {
  const a = JSON.parse((await phone()('/api/state')).raw).build;
  const b = JSON.parse((await phone()('/api/state')).raw).build;
  assert.ok(a && b && a !== b);
});

test('a page whose build differs from the server reloads once and records it', async () => {
  const html = (await phone('build-OLD')('/')).raw;
  const r = await runPage(html, 'build-NEW');
  assert.equal(r.reloads, 1);
  assert.equal(r.session['phone-reloaded-for'], 'build-NEW');
});

test('after the one reload a still-different build does not reload again', async () => {
  const html = (await phone('build-OLD')('/')).raw;
  const r = await runPage(html, 'build-NEW', { 'phone-reloaded-for': 'build-NEW' });
  assert.equal(r.reloads, 0);
  assert.match(r.stamp, /reload/);
});

test('a half-typed answer defers the reload; a focused textarea does too', async () => {
  const html = (await phone('build-OLD')('/')).raw;
  const typed = await runPage(html, 'build-NEW', {}, { textareas: [{ value: 'half an answer' }] });
  assert.equal(typed.reloads, 0);
  assert.equal(typed.session['phone-reloaded-for'], undefined);
  const focused = await runPage(html, 'build-NEW', {}, { active: { tagName: 'TEXTAREA', value: '' } });
  assert.equal(focused.reloads, 0);
  const idle = await runPage(html, 'build-NEW', {}, { textareas: [{ value: '' }] });
  assert.equal(idle.reloads, 1);
});

test('a buildId containing $& is served literally', async () => {
  const page = (await phone('b$&x')('/')).raw;
  assert.ok(page.includes("var BUILD = 'b$&x'"));
});

test('a matching build never reloads', async () => {
  const html = (await phone('build-SAME')('/')).raw;
  assert.equal((await runPage(html, 'build-SAME')).reloads, 0);
});

test('a plain answer to a secret ask tells the page to reload', async () => {
  const r = JSON.parse((await phone('b')('/api/answer', { taskId: 'pilot', q: Q, text: 'x' })).raw);
  assert.equal(r.ok, false);
  assert.equal(r.reload, true);
  assert.match(r.error, /reload/i);
  assert.ok(!/Save field/.test(r.error));
});
