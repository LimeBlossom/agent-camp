'use strict';

// A jailed client and its upstream in one process, apart from the test's main thread
// (test/jail-proxy-off-main.test.cjs). Prints {"port"} once the upstream listens, then on a
// "go <sock> <ms>" stdin line streams through the proxy for <ms> and prints the result.

const net = require('node:net');

const CHUNK_EVERY_MS = 100;

const upstream = net.createServer((s) => {
  const timer = setInterval(() => s.write('x'), CHUNK_EVERY_MS);
  s.on('close', () => clearInterval(timer));
  s.on('error', () => clearInterval(timer));
});

/** One CONNECT through the proxy; resolves with its status line. */
function connectStatus(sock, target) {
  return new Promise((resolve) => {
    const c = net.createConnection(sock, () => c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = '';
    c.on('data', (d) => {
      buf += d.toString('latin1');
      const eol = buf.indexOf('\r\n');
      if (eol >= 0) { resolve(buf.slice(0, eol)); c.destroy(); }
    });
    c.on('error', (e) => resolve(`error ${e.message}`));
    c.on('close', () => resolve(buf.split('\r\n')[0] || 'closed'));
  });
}

function stream(sock, port, ms) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const arrivals = [];
    let error = null;
    let established = false;
    const c = net.createConnection(sock, () => c.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
    c.on('data', (d) => {
      if (!established) { established = d.toString('latin1').startsWith('HTTP/1.1 200'); return; }
      for (let i = 0; i < d.length; i++) arrivals.push(Date.now() - startedAt);
    });
    c.on('error', (e) => { error = e.message; });
    c.on('close', () => { if (Date.now() - startedAt < ms) error = error ?? 'closed early'; });
    setTimeout(() => {
      c.destroy();
      resolve({ established, arrivals, error });
    }, ms);
  });
}

upstream.listen(0, '127.0.0.1', () => {
  const { port } = upstream.address();
  process.stdout.write(JSON.stringify({ port }) + '\n');
  let line = '';
  process.stdin.on('data', async (d) => {
    line += d.toString();
    const nl = line.indexOf('\n');
    if (nl < 0) return;
    const [, sock, ms] = line.slice(0, nl).split(' ');
    process.stdin.pause();
    const [streamed, allowed, denied] = await Promise.all([
      stream(sock, port, Number(ms)),
      // Asked while main is blocked: the child decides from the last list main sent.
      new Promise((r) => setTimeout(r, 2 * CHUNK_EVERY_MS)).then(() => connectStatus(sock, 'allowed.invalid:443')),
      new Promise((r) => setTimeout(r, 2 * CHUNK_EVERY_MS)).then(() => connectStatus(sock, 'denied.invalid:443'))
    ]);
    process.stdout.write(JSON.stringify({ ...streamed, allowed, denied }) + '\n');
    process.exit(0);
  });
});
