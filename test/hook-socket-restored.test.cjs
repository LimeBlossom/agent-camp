'use strict';
// Hive log 2026-12-23 04:49:51: a second Camp quit and removed hooks.sock from under the first, whose server kept
// listening on the deleted file. No hook reached Camp again, and agents were restarted or crashed until it was restarted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');
const { HookServer } = loadTs('src/main/hooks.ts');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-'));
  const sock = path.join(dir, 'hooks.sock');
  const logs = [];
  const server = new HookServer({ sockPath: () => sock, appendLog: (e) => logs.push(e) }, () => null, () => ({}));
  t.after(() => { server.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { sock, logs, server };
}
const connect = async (sock) => { const c = net.createConnection(sock); await once(c, 'connect'); c.destroy(); };

test('a hook server whose socket file was removed takes hooks again', async (t) => {
  const { sock, logs, server } = setup(t);
  server.start();
  await once(server.server, 'listening');
  await connect(sock);
  fs.rmSync(sock);
  server.restoreSocket();
  await once(server.server, 'listening');
  await connect(sock);
  assert.deepEqual(logs.map((l) => l.kind), ['hook-socket-restored']);
});

test('a socket that is still there, or a stopped server, is left alone', async (t) => {
  const { sock, logs, server } = setup(t);
  server.start();
  const first = server.server;
  await once(first, 'listening');
  server.restoreSocket();
  assert.equal(server.server, first);
  server.stop();
  server.restoreSocket();
  assert.equal(fs.existsSync(sock), false);
  assert.deepEqual(logs, []);
});
