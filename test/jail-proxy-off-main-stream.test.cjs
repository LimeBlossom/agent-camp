'use strict';

// Card snip-20261209-145032: a blocked Camp main thread cannot stop a jailed agent's stream.

const test = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { ROOT, fixture, blockMain } = require('../test-support/jail-proxy-off-main-fixture.cjs');

const MAIN_BLOCK_MS = 10_000;
const STREAM_MS = MAIN_BLOCK_MS + 2_000;
const CHUNK_EVERY_MS = 100;
/** Most of the chunks the upstream sends while main is blocked must arrive while it is blocked. */
const MIN_SHARE_DURING_BLOCK = 0.8;

test('a 10 s main-thread block does not stop a jailed stream through the proxy', { timeout: STREAM_MS + 10_000 }, async (t) => {
  const { host, sock } = fixture(t);
  const client = spawn(process.execPath, [join(ROOT, 'test-support/jail-proxy-stream-client.cjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => client.kill());
  const lines = [];
  let pending = '';
  let wake = null;
  client.stdout.on('data', (d) => {
    pending += d.toString();
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) { lines.push(JSON.parse(pending.slice(0, nl))); pending = pending.slice(nl + 1); wake?.(); }
  });
  const nextLine = async () => { while (!lines.length) await new Promise((r) => { wake = r; }); return lines.shift(); };

  const { port } = await nextLine();
  const denies = [];
  const proxy = await host.startJail({
    sock, loopbackPorts: [port], connectTimeoutMs: 3_000,
    allow: () => ['allowed.invalid'],
    onDeny: (h) => denies.push(h)
  });
  t.after(() => proxy.close());

  client.stdin.write(`go ${sock} ${STREAM_MS}\n`);
  await new Promise((r) => setTimeout(r, CHUNK_EVERY_MS));
  const blockFrom = Date.now();
  blockMain(MAIN_BLOCK_MS);
  const blockTo = Date.now();
  const r = await nextLine();

  assert.equal(r.established, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.error, null, `stream cut: ${r.error}`);
  // Arrival offsets are from the stream's start; the block started within ~CHUNK_EVERY_MS of it.
  const blockMs = blockTo - blockFrom;
  const during = r.arrivals.filter((ms) => ms >= CHUNK_EVERY_MS * 2 && ms <= blockMs).length;
  const expected = blockMs / CHUNK_EVERY_MS;
  assert.ok(during >= expected * MIN_SHARE_DURING_BLOCK, `only ${during} of ~${Math.round(expected)} chunks arrived while main was blocked`);
  // Decided from the last list main sent: allowed is dialed (502/504 for an .invalid host), denied gets 403.
  assert.doesNotMatch(r.allowed, / 403 /, r.allowed);
  assert.match(r.allowed, /^HTTP\/1\.1 50[24] /, r.allowed);
  assert.match(r.denied, /^HTTP\/1\.1 403 /, r.denied);
  // The deny report crossed to main once main ran again.
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(denies, ['denied.invalid']);
});
