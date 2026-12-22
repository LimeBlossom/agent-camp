'use strict';

// Card 613: headless Chrome inside the jail could not open any socket (EACCES from socket(2),
// net::ERR_ACCESS_DENIED) because Ubuntu's AppArmor "chrome" profile attaches to
// /opt/google/chrome/chrome and, stacked under bwrap's profile, denies the network.
// The jail runs the install from another path.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const http = require('node:http');
const loadTs = require('../test-support/load-ts.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { jailArgv, chromeRelocation, installJailNet, CHROME_DIR, CHROME_JAIL_DIR, JAIL_BWRAP, JAIL_NET_SOCK } = loadTs('src/main/agentJail.ts');
const { startJailProxy } = loadTs('src/main/jailProxy.ts');

test('the jail binds the Chrome install at another path and leaves a symlink at the old one', () => {
  const root = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-chrome-')));
  try {
    const dir = join(root, 'google', 'chrome');
    mkdirSync(dir, { recursive: true });
    assert.deepEqual(chromeRelocation(dir, join(root, 'google', 'chrome-jail')),
      ['--tmpfs', join(root, 'google'), '--ro-bind', dir, join(root, 'google', 'chrome-jail'), '--symlink', 'chrome-jail', dir]);
    assert.deepEqual(chromeRelocation(join(root, 'absent')), [], 'no Chrome, no extra mounts');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('jailArgv relocates Chrome before any bind and never mounts it at its AppArmor-attached path', { skip: !existsSync(CHROME_DIR) }, () => {
  const a = jailArgv({ writable: ['/w'], readOnly: [], hidden: [], cwd: '/c' }, ['/bin/true']);
  const bind = a.findIndex((x, i) => x === '--ro-bind' && a[i + 1] === CHROME_DIR && a[i + 2] === CHROME_JAIL_DIR);
  assert.ok(bind > 0, 'install bound at the jail path');
  assert.ok(bind < a.indexOf('/w'), 'before the writable binds');
  assert.ok(!a.some((x, i) => x === '--ro-bind' && a[i + 2] === CHROME_DIR), 'nothing bound onto the attached path');
});

const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => existsSync(p));
const PROBE = 'cd "$1"; export HOME="$1" XDG_CONFIG_HOME="$1/cfg" XDG_DATA_HOME="$1/data"; (python3 -m http.server 8765 --bind 127.0.0.1 >/dev/null 2>&1 &); sleep 1; '
  + '"$2" --headless=new --no-sandbox --disable-gpu --disable-breakpad --user-data-dir="$1/ud" --dump-dom http://127.0.0.1:8765/index.html 2>&1';

test('headless Chrome in the jail loads a page from a local server', { skip: liveJailSkip(JAILED, existsSync(JAIL_BWRAP)) || (!CHROME && 'no Chrome') }, () => {
  const root = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-chrome-live-')));
  try {
    writeFileSync(join(root, 'index.html'), '<h1>jail-chrome-ok</h1>');
    const plan = { writable: [root], readOnly: [], hidden: [], cwd: root };
    const r = spawnSync(JAIL_BWRAP, jailArgv(plan, ['/bin/sh', '-c', PROBE, 'probe', root, CHROME]), { encoding: 'utf8', timeout: 90000 });
    assert.match(r.stdout, /jail-chrome-ok/, r.stdout.slice(-400));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The card's real case: a worker with netAllow runs under --unshare-net, so Chrome reaches the host
// server only through jail-net.cjs (loopback port -> host proxy.sock -> host loopback server).
test('headless Chrome in a --unshare-net jail loads a page through the loopback forwarder', { skip: liveJailSkip(JAILED, existsSync(JAIL_BWRAP)) || (!CHROME && 'no Chrome') }, async () => {
  const root = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-chrome-net-')));
  const server = http.createServer((_q, res) => { res.setHeader('content-type', 'text/html'); res.end('<h1>jail-chrome-net-ok</h1>'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const netDir = join(root, 'net');
  mkdirSync(netDir);
  installJailNet(netDir);
  const proxy = await startJailProxy({ sock: join(netDir, JAIL_NET_SOCK), allow: () => ['localhost', '127.0.0.1'], loopbackPorts: [port], onDeny: () => {} });
  try {
    const plan = { writable: [root], readOnly: [], hidden: [], cwd: root, net: { dir: netDir, node: process.execPath, proxyPort: 18080, loopbackPorts: [port] } };
    const probe = 'cd "$1"; export HOME="$1" XDG_CONFIG_HOME="$1/cfg" XDG_DATA_HOME="$1/data"; '
      + '"$2" --headless=new --no-sandbox --disable-gpu --disable-breakpad --user-data-dir="$1/ud" --dump-dom http://127.0.0.1:' + port + '/ 2>&1';
    const out = await new Promise((resolve) => {
      const c = spawn(JAIL_BWRAP, jailArgv(plan, ['/bin/sh', '-c', probe, 'probe', root, CHROME]));
      let o = '';
      c.stdout.on('data', (d) => { o += d; });
      c.once('close', () => resolve(o));
    });
    assert.match(out, /jail-chrome-net-ok/, out.slice(-400));
  } finally {
    proxy.close({ unlink: true });
    await new Promise((r) => server.close(r));
    rmSync(root, { recursive: true, force: true });
  }
});

test('with net, the relocation is still bound before the net forwarder runs Chrome', () => {
  const net = { dir: '/n', node: '/node', proxyPort: 18080, loopbackPorts: [1234] };
  const a = jailArgv({ writable: [], readOnly: [], hidden: [], cwd: '/c', net }, ['/bin/true']);
  assert.ok(a.includes('--unshare-net'));
  if (existsSync(CHROME_DIR)) assert.ok(a.indexOf(CHROME_JAIL_DIR) > 0 && a.indexOf(CHROME_JAIL_DIR) < a.indexOf('--unshare-net'));
});
