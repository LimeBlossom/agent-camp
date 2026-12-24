'use strict';

// Card 613: headless Chrome inside the jail could not open any socket (EACCES from socket(2),
// net::ERR_ACCESS_DENIED) because Ubuntu's AppArmor "chrome" profile attaches to
// /opt/google/chrome/chrome and, stacked under bwrap's profile, denies the network.
// The jail runs the install from another path.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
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
// Runs inside the jail. Chrome is spawned from the listen callback with the port the kernel gave, so
// it cannot start before the server answers and no other run can hold the port.
// argv: page dir, listen delay (ms, to force the race in a test), Chrome, its args.
const SERVE = `
const http = require('node:http'), fs = require('node:fs'), { spawn } = require('node:child_process');
const [dir, delay, bin, ...args] = process.argv.slice(1);
const server = http.createServer((_q, res) => { res.setHeader('content-type', 'text/html'); res.end(fs.readFileSync(dir + '/index.html')); });
const done = (code) => { process.exitCode = code; server.close(); server.closeAllConnections(); };
setTimeout(() => server.listen(0, '127.0.0.1', () => {
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir + '/cfg', XDG_DATA_HOME: dir + '/data' };
  const child = spawn(bin, [...args, 'http://127.0.0.1:' + server.address().port + '/index.html'], { cwd: dir, env, stdio: 'inherit' });
  child.once('error', (e) => { console.log(e.message); done(127); });
  child.once('exit', (code) => done(code ?? 1));
}), Number(delay));
`;
const chromeArgs = (root) => ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-breakpad', '--user-data-dir=' + join(root, 'ud'), '--dump-dom'];
const serveArgv = (root, delayMs, bin, args = []) => [process.execPath, '-e', SERVE, root, String(delayMs), bin, ...args];

/** Runs argv in the jail; `signal` is a hang guard only, the verdict is what the run printed and returned. */
function runInJail(plan, argv, signal, onOutput = () => {}) {
  const child = spawn(JAIL_BWRAP, jailArgv(plan, argv), { signal, killSignal: 'SIGKILL' });
  let out = '';
  const collect = (d) => { out += d; onOutput(out); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (e) => { out += e.message; });
  return new Promise((resolve) => child.once('close', (status) => resolve({ status, out })));
}

/** A jail fixture holding the page, removed after the test. */
function liveFixture(t) {
  const root = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-chrome-live-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'index.html'), '<h1>jail-chrome-ok</h1>');
  return { root, plan: { writable: [root], readOnly: [], hidden: [], cwd: root } };
}

const LIVE = liveJailSkip(JAILED, existsSync(JAIL_BWRAP));

test('headless Chrome in the jail loads a page from a local server', { skip: LIVE || (!CHROME && 'no Chrome') }, async (t) => {
  // Hold the port the old probe used: the run must not care who has it.
  const squatter = http.createServer((_q, res) => res.end('squatter'));
  await new Promise((resolve) => squatter.once('error', resolve).listen(8765, '127.0.0.1', resolve));
  t.after(() => { squatter.close(); squatter.closeAllConnections(); });
  const { root, plan } = liveFixture(t);
  const r = await runInJail(plan, serveArgv(root, 0, CHROME, chromeArgs(root)), t.signal);
  assert.match(r.out, /jail-chrome-ok/, r.out.slice(-400));
  assert.equal(r.status, 0, r.out.slice(-400));
});

test('the in-jail server is listening before the browser starts, however late listen happens', { skip: LIVE }, async (t) => {
  const { root, plan } = liveFixture(t);
  const get = join(root, 'get.cjs');
  writeFileSync(get, "require('node:http').get(process.argv[2], (r) => r.pipe(process.stdout)).on('error', (e) => { console.log(e.message); process.exitCode = 1; });");
  const LATE_LISTEN_MS = 500;
  const r = await runInJail(plan, serveArgv(root, LATE_LISTEN_MS, process.execPath, [get]), t.signal);
  assert.match(r.out, /jail-chrome-ok/, r.out);
  assert.equal(r.status, 0, r.out);
});

test('a browser that fails or cannot start ends the jail run with its status', { skip: LIVE }, async (t) => {
  const { root, plan } = liveFixture(t);
  const failed = await runInJail(plan, serveArgv(root, 0, '/bin/false'), t.signal);
  assert.equal(failed.status, 1, failed.out);
  const missing = await runInJail(plan, serveArgv(root, 0, join(root, 'no-such-chrome')), t.signal);
  assert.equal(missing.status, 127, missing.out);
});

test('aborting a jail run takes down a browser that never exits', { skip: LIVE }, async (t) => {
  const { root, plan } = liveFixture(t);
  const hang = new AbortController();
  const argv = serveArgv(root, 0, process.execPath, ['-e', "console.log('hung-browser'); setInterval(() => {}, 1000);"]);
  // close needs every holder of the output pipes gone, so resolving proves nothing survived.
  const r = await runInJail(plan, argv, AbortSignal.any([t.signal, hang.signal]), (out) => { if (out.includes('hung-browser')) hang.abort(); });
  assert.match(r.out, /hung-browser/, r.out);
});

// The card's real case: a worker with netAllow runs under --unshare-net, so Chrome reaches the host
// server only through jail-net.cjs (loopback port -> host proxy.sock -> host loopback server).
test('headless Chrome in a --unshare-net jail loads a page through the loopback forwarder', { skip: LIVE || (!CHROME && 'no Chrome') }, async (t) => {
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
      const c = spawn(JAIL_BWRAP, jailArgv(plan, ['/bin/sh', '-c', probe, 'probe', root, CHROME]), { signal: t.signal, killSignal: 'SIGKILL' });
      c.on('error', () => {}); // close still follows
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
