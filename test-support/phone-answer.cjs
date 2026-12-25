'use strict';

// POST /api/answer on a real phone server whose deps are a test's ledger and router. No socket is opened.
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const loadTs = require('./load-ts.cjs');

const { startPhoneServer } = loadTs('src/main/phone.ts');

/** The phone intake, on `hive`'s tasks, patchTask and routeHumanAnswer; `over` adds or replaces deps. */
function phoneAnswer(hive, body, over = {}) {
  let handler;
  const deps = {
    token: () => 'tok',
    state: () => ({ agents: [] }),
    tasks: () => hive.tasks(),
    patchTask: (id, patch) => hive.patchTask(id, patch),
    sendToGod: () => { throw new Error('routeAnswer is wired'); },
    routeAnswer: (id, q, a) => { hive.routeHumanAnswer(id, q, a); },
    enqueue: () => true,
    roots: () => [],
    ...over
  };
  const originalCreate = http.createServer, originalInterfaces = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (cb) => { handler = cb; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer(deps));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    Object.assign(req, { url: '/api/answer', method: 'POST', headers: { authorization: 'Bearer tok' } });
    req.destroy = () => reject(new Error('request destroyed'));
    handler(req, { writeHead() {}, setHeader() {}, end(raw) { try { resolve(JSON.parse(raw)); } catch (e) { reject(e); } } });
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
}

module.exports = { phoneAnswer };
