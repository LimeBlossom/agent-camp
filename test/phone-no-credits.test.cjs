'use strict';

// Lime 12-01: the credits reading lives in desktop Settings only; the phone carries none of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const os = require('node:os');
const loadTs = require('../test-support/load-ts.cjs');

const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');

function phone() {
  let handler;
  let anchorCalls = 0;
  const deps = {
    token: () => 'tok', state: () => ({ agents: [] }), tasks: () => ({ tasks: [] }), patchTask: () => true,
    sendToGod() {}, enqueue: () => true, roots: () => [],
    // Extra deps a stale wiring might still pass; the phone must ignore them.
    creditsLine: () => 'Promo credit about $9.00 left',
    setCreditsAnchor: () => { anchorCalls++; return { ok: true }; },
  };
  const oc = http.createServer, oi = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally { http.createServer = oc; os.networkInterfaces = oi; }
  const req = (p, body) => new Promise((resolve, reject) => {
    const r = new EventEmitter();
    Object.assign(r, { url: p, method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer tok' } });
    r.destroy = () => reject(new Error('destroyed'));
    let status;
    handler(r, { writeHead(c) { status = c; }, setHeader() {}, end(raw) { resolve({ status, raw: String(raw) }); } });
    r.emit('data', Buffer.from(JSON.stringify(body ?? {})));
    r.emit('end');
  });
  return { req, anchorCalls: () => anchorCalls };
}

test('the phone page has no credits card, inputs or Set reading button', () => {
  assert.ok(!/credits/i.test(PHONE_PAGE), 'page mentions credits');
  assert.ok(!PHONE_PAGE.includes('Set reading'));
  assert.ok(!PHONE_PAGE.includes('Console balance'));
});

test('the phone state payload has no credits field', async () => {
  const { req } = phone();
  assert.ok(!('credits' in JSON.parse((await req('/api/state')).raw)));
});

test('POST /api/credits-anchor is gone and never reaches the ledger', async () => {
  const { req, anchorCalls } = phone();
  const r = await req('/api/credits-anchor', { balanceUsd: '5' });
  assert.equal(r.status, 404);
  assert.equal(anchorCalls(), 0);
});
