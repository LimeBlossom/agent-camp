'use strict';

// Card snip-20261209-145032: the jail proxies run in their own process, so allow/deny decisions
// still reach main. The blocked-main stream test is in jail-proxy-off-main-stream.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { ALLOW_QUERY_TIMEOUT_MS, fixture, statusOf } = require('../test-support/jail-proxy-off-main-fixture.cjs');

test('with main free, the allowlist is read per request: a grant applies at once, and deny and connect-fail reach main', async (t) => {
  const { host, sock } = fixture(t);
  const list = [];
  const denies = [];
  const fails = [];
  const proxy = await host.startJail({
    sock, loopbackPorts: [], connectTimeoutMs: 3_000,
    allow: () => list,
    onDeny: (h, d) => denies.push([h, d.method]),
    onConnectFail: (i) => fails.push(i.host)
  });
  t.after(() => proxy.close());

  assert.match(await statusOf(sock, 'grant.invalid:443'), /^HTTP\/1\.1 403 /);
  assert.deepEqual(denies, [['grant.invalid', 'CONNECT']]);
  list.push('grant.invalid');
  const t0 = Date.now();
  assert.match(await statusOf(sock, 'grant.invalid:443'), /^HTTP\/1\.1 50[24] /);
  assert.ok(Date.now() - t0 < ALLOW_QUERY_TIMEOUT_MS + 3_000 + 1_000);
  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(fails, ['grant.invalid']);
});

test('the local inference proxy runs off main too and reports its in-flight count', async (t) => {
  const http = require('node:http');
  const { host, sock } = fixture(t);
  let release;
  const upstream = http.createServer((req, res) => { release = () => res.end('{}'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const { LOCAL_MODEL } = loadTs('src/shared/localModel.ts');
  const proxy = await host.startLocal(sock, new URL(`http://127.0.0.1:${upstream.address().port}`));
  t.after(() => proxy.close());

  const body = JSON.stringify({ model: LOCAL_MODEL, messages: [], max_tokens: 1 });
  const done = new Promise((resolve) => {
    const req = http.request({ socketPath: sock, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.end(body);
  });
  while (!release) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(proxy.inFlight(), 1);
  release();
  assert.equal(await done, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(proxy.inFlight(), 0);
});

test('a child that dies after its minimum uptime is respawned with its proxies', { timeout: 20_000 }, async (t) => {
  const { host, sock } = fixture(t);
  const proxy = await host.startJail({ sock, loopbackPorts: [], allow: () => [], onDeny: () => {} });
  t.after(() => proxy.close());
  host.spawnedAt = 0;
  host.child.kill('SIGKILL');
  let status = '';
  for (let i = 0; i < 50 && !/ 403 /.test(status); i++) {
    await new Promise((r) => setTimeout(r, 100));
    status = await statusOf(sock, 'x.invalid:443');
  }
  assert.match(status, /^HTTP\/1\.1 403 /);
});

test('a proxy whose relaunch fails after a child death reports its socket through onLost', { timeout: 20_000 }, async (t) => {
  const fs = require('node:fs');
  let report;
  const lost = new Promise((r) => { report = r; });
  const { host, sock } = fixture(t, { onLost: report });
  const proxy = await host.startJail({ sock, loopbackPorts: [], allow: () => [], onDeny: () => {} });
  t.after(() => proxy.close());
  fs.rmSync(sock, { force: true });
  fs.mkdirSync(sock);
  host.spawnedAt = 0;
  host.child.kill('SIGKILL');
  assert.deepEqual(await lost, [sock]);
});
