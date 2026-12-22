'use strict';
// Shared by the jail-proxy-off-main*.test.cjs files.
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { jailFixtureRoot } = require('./jail-test-env.cjs');
const loadTs = require('./load-ts.cjs');

const ROOT = join(__dirname, '..');
const { JailProxyHost, ALLOW_QUERY_TIMEOUT_MS } = loadTs('src/main/jailProxyHost.ts');

function fixture(t, hostOpts = {}) {
  const dir = mkdtempSync(join(jailFixtureRoot(), 'jail-off-main-'));
  const script = join(dir, 'child.cjs');
  writeFileSync(script, `require(${JSON.stringify(join(ROOT, 'test-support/load-ts.cjs'))})('src/main/jailProxyChild.ts');\n`);
  const host = new JailProxyHost({ script, ...hostOpts });
  t.after(() => { host.dispose(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, host, sock: join(dir, 'proxy.sock') };
}

function blockMain(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function statusOf(sock, target) {
  const net = require('node:net');
  return new Promise((resolve) => {
    const c = net.createConnection(sock, () => c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = '';
    c.on('data', (d) => {
      buf += d.toString('latin1');
      const eol = buf.indexOf('\r\n');
      if (eol >= 0) { resolve(buf.slice(0, eol)); c.destroy(); }
    });
    c.on('error', (e) => resolve(`error ${e.message}`));
  });
}

module.exports = { ROOT, JailProxyHost, ALLOW_QUERY_TIMEOUT_MS, fixture, blockMain, statusOf };
