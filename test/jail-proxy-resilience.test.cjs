'use strict';

// Card 2411: jail-net proxy resilience, upstream connect timeout & logging, and stall-ladder proxy health-check.

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { existsSync, mkdtempSync, rmSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { installJailNet, JAIL_NET_SCRIPT } = loadTs('src/main/agentJail.ts');
const jailProxyMod = loadTs('src/main/jailProxy.ts');
const stallLadderMod = loadTs('src/main/stallLadder.ts');
const { NoProgressWatch, NO_PROGRESS_MS } = loadTs('src/main/quotaWatch.ts');

const { startJailProxy } = jailProxyMod;

/** Reserve an ephemeral port on 127.0.0.1 and release it so jail-net.cjs can bind it. */
async function freePort() {
  const s = net.createServer();
  await new Promise((res, rej) => { s.once('error', rej); s.listen(0, '127.0.0.1', res); });
  const { port } = s.address();
  await new Promise((res) => s.close(res));
  return port;
}

/** Wait until every pattern matches the child's stderr; the deadline only bounds the wait. */
async function waitForStderr(getStderr, patterns, deadlineMs = STDERR_WAIT_MS) {
  const deadline = Date.now() + deadlineMs;
  while (!patterns.every((p) => p.test(getStderr())) && Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, STDERR_POLL_MS));
  }
  return getStderr();
}
const STDERR_WAIT_MS = 5000;
const STDERR_POLL_MS = 10;
const UPSTREAM_CONNECT_SETTLE_MS = 50;
const RECOVER_WAIT_MS = 5000;
const LATE_REQUEST_TIMEOUT_MS = 1000;

/** Real net.Socket that never connects (simulates a SYN-blackholed upstream without fake EventEmitters). */
function realHangingNetSocket() {
  const sock = new net.Socket();
  assert.ok(sock instanceof net.Socket);
  return sock;
}

/** Resolve true once 127.0.0.1:port accepts a TCP connection. */
function acceptsTcp(port) {
  return new Promise((res) => {
    const c = net.createConnection(port, '127.0.0.1');
    c.once('connect', () => { c.destroy(); res(true); });
    c.once('error', () => res(false));
  });
}

/**
 * Spawn jail-net.cjs directly on loopback (no bwrap required) on fresh ports and wait until every port accepts TCP.
 * freePort releases its port before the child binds it, so a parallel process can take it in between: on EADDRINUSE,
 * spawn again on new ports.
 */
async function spawnJailNet(t, dir, sock, envExtra = {}, loopPortCount = 0) {
  installJailNet(dir);
  for (let attempt = 1; ; attempt++) {
    const proxyPort = await freePort();
    const loopPorts = [];
    for (let i = 0; i < loopPortCount; i++) loopPorts.push(await freePort());
    const child = spawn(
      process.execPath,
      [join(dir, JAIL_NET_SCRIPT), sock, String(proxyPort), loopPorts.join(','), '--', process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
      { env: { ...process.env, ...envExtra }, stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    t.after(async () => {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* gone */ }
        await new Promise((res) => {
          const g = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } res(); }, 500);
          child.once('exit', () => { clearTimeout(g); res(); });
        });
      }
      child.stderr?.destroy();
      child.unref();
    });
    const exited = new Promise((res) => child.once('exit', res));
    const deadline = Date.now() + JAIL_NET_LISTEN_WAIT_MS;
    const pendingPorts = [proxyPort, ...loopPorts];
    while (pendingPorts.length && child.exitCode === null && Date.now() < deadline) {
      if (await acceptsTcp(pendingPorts[0])) pendingPorts.shift();
      else await new Promise((res) => setTimeout(res, 25));
    }
    if (!pendingPorts.length && child.exitCode === null) return { child, getStderr: () => stderr, proxyPort, loopPorts };
    if (child.exitCode !== null) {
      await exited;
      if (!child.stderr.closed) await new Promise((res) => child.stderr.once('close', res).once('error', res));
      if (/EADDRINUSE/.test(stderr) && attempt < JAIL_NET_SPAWN_ATTEMPTS) continue;
      throw new Error(`jail-net exited early (${child.exitCode}): ${stderr}`);
    }
    throw new Error(`jail-net did not listen on ${pendingPorts.join(',')}: ${stderr}`);
  }
}
const JAIL_NET_LISTEN_WAIT_MS = 3000;
const JAIL_NET_SPAWN_ATTEMPTS = 5;

test('work 1: a hanging slow upstream (real net.Socket) times out cleanly while a second CONNECT is still accepted and relayed', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-proxy-slow-')));
  const sock = join(dir, 'proxy.sock');
  const fastServer = net.createServer((s) => {
    s.on('data', (d) => {
      if (d.toString('utf8').includes('ping')) s.write('pong');
    });
  });
  await new Promise((res) => fastServer.listen(0, '127.0.0.1', res));
  const fastPort = fastServer.address().port;

  const slowSockets = [];
  const failures = [];
  const proxy = await startJailProxy({
    sock,
    allow: () => ['allowed.test'],
    loopbackPorts: [],
    onDeny: () => {},
    connectTimeoutMs: 150,
    onConnectFail: (info) => failures.push(info),
    connectTo: (host) => (host === 'slow.allowed.test' ? { host: '127.0.0.1', port: 1 } : { host: '127.0.0.1', port: fastPort }),
    dial: (port) => {
      if (port === 1) {
        const s = realHangingNetSocket();
        slowSockets.push(s);
        return s;
      }
      return net.createConnection(fastPort, '127.0.0.1');
    }
  });
  t.after(() => {
    proxy.close();
    fastServer.closeAllConnections?.();
    fastServer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { proxyPort } = await spawnJailNet(t, dir, sock);

  const slowDone = new Promise((res, rej) => {
    const c = net.createConnection(proxyPort, '127.0.0.1');
    let out = '';
    const guard = setTimeout(() => { c.destroy(); rej(new Error('slow CONNECT never timed out')); }, 1500);
    c.on('data', (d) => { out += d.toString('latin1'); });
    c.on('close', () => { clearTimeout(guard); res(out); });
    c.on('error', () => { clearTimeout(guard); res(out); });
    c.write('CONNECT slow.allowed.test:443 HTTP/1.1\r\nHost: slow.allowed.test:443\r\n\r\n');
  });

  await new Promise((res) => setTimeout(res, 20));

  const fastReply = await new Promise((res, rej) => {
    const c = net.createConnection(proxyPort, '127.0.0.1');
    let buf = '';
    let established = false;
    const guard = setTimeout(() => { c.destroy(); rej(new Error('second CONNECT timed out while slow upstream held')); }, 1000);
    c.on('data', (d) => {
      buf += d.toString('latin1');
      if (!established && buf.includes('\r\n\r\n')) {
        established = true;
        assert.match(buf, /^HTTP\/1\.[01] 200/);
        c.write('ping');
      } else if (established && buf.includes('pong')) {
        clearTimeout(guard);
        c.destroy();
        res(buf);
      }
    });
    c.on('error', (e) => { clearTimeout(guard); rej(e); });
    c.write('CONNECT fast.allowed.test:443 HTTP/1.1\r\nHost: fast.allowed.test:443\r\n\r\n');
  });
  assert.ok(fastReply.includes('pong'));

  const slowOut = await slowDone;
  assert.match(slowOut, /^HTTP\/1\.[01] 504/);
  assert.equal(slowSockets.length, 1);
  assert.equal(slowSockets[0].destroyed, true, 'hanging upstream net.Socket must be destroyed on timeout');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].host, 'slow.allowed.test');
  assert.equal(failures[0].reason, 'timeout');
  assert.ok(failures[0].durationMs >= 100, `expected durationMs >= 100, got ${failures[0].durationMs}`);
});

test('work 1: closing client before upstream connects destroys the real net.Socket (no leak)', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-proxy-leak-')));
  const sock = join(dir, 'proxy.sock');
  const created = [];
  const proxy = await startJailProxy({
    sock,
    allow: () => ['allowed.test'],
    loopbackPorts: [],
    onDeny: () => {},
    connectTimeoutMs: 5000,
    connectTo: () => ({ host: '127.0.0.1', port: 9 }),
    dial: () => {
      const s = realHangingNetSocket();
      created.push(s);
      return s;
    }
  });
  t.after(() => { proxy.close(); rmSync(dir, { recursive: true, force: true }); });

  const c = net.createConnection(sock);
  t.after(() => c.destroy());
  c.write('CONNECT slow.allowed.test:443 HTTP/1.1\r\nHost: slow.allowed.test:443\r\n\r\n');
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(created.length, 1);
  c.destroy();
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(created[0].destroyed, true, 'upstream net.Socket leaked after client closed');
});

test('work 2: failed upstream connect logs one line with host and duration; allowlist boundary stays enforced', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-proxy-log-')));
  const sock = join(dir, 'proxy.sock');
  const closedPort = await freePort();
  const failures = [];
  const denied = [];
  const proxy = await startJailProxy({
    sock,
    allow: () => ['googleapis.com'],
    loopbackPorts: [],
    onDeny: (host) => denied.push(host),
    onConnectFail: (info) => failures.push(info),
    connectTo: () => ({ host: '127.0.0.1', port: closedPort })
  });
  t.after(() => { proxy.close(); rmSync(dir, { recursive: true, force: true }); });

  const reply = await new Promise((res, rej) => {
    const c = net.createConnection(sock);
    let out = '';
    c.on('data', (d) => { out += d.toString('latin1'); });
    c.on('close', () => res(out));
    c.on('error', rej);
    c.write('CONNECT dead.googleapis.com:443 HTTP/1.1\r\nHost: dead.googleapis.com:443\r\n\r\n');
  });
  assert.match(reply, /^HTTP\/1\.[01] 502/);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].host, 'dead.googleapis.com');
  assert.equal(failures[0].port, 443);
  assert.ok(typeof failures[0].durationMs === 'number' && failures[0].durationMs >= 0);
  assert.ok(typeof failures[0].line === 'string' && !failures[0].line.includes('\n'), 'single log line');
  assert.ok(failures[0].line.includes('dead.googleapis.com'), 'log line includes host');
  assert.match(failures[0].line, /\d+ms/, 'log line includes duration');

  for (const forbidden of ['registry.npmjs.org', 'api.anthropic.com']) {
    const r = await new Promise((res, rej) => {
      const c = net.createConnection(sock);
      let out = '';
      c.on('data', (d) => { out += d.toString('latin1'); });
      c.on('close', () => res(out));
      c.on('error', rej);
      c.write(`CONNECT ${forbidden}:443 HTTP/1.1\r\nHost: ${forbidden}:443\r\n\r\n`);
    });
    assert.match(r, /^HTTP\/1\.[01] 403/);
  }
  assert.deepEqual(denied, ['registry.npmjs.org', 'api.anthropic.com']);
  assert.equal(failures.length, 1, 'denied hosts must not trigger connect-fail logging');
});

test('work 2: jail-net.cjs logs on missing sock, times out on a hanging (accept-but-silent) sock in both HTTP and preface modes, and recovers', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-net-hang-sock-')));
  const sock = join(dir, 'proxy.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { getStderr, proxyPort, loopPorts: [loopPort] } = await spawnJailNet(t, dir, sock, { JAIL_NET_CONNECT_TIMEOUT_MS: '150' }, 1);

  // 1) Missing socket -> logs connect failure.
  await new Promise((res) => {
    const c = net.createConnection(proxyPort, '127.0.0.1');
    const guard = setTimeout(() => { c.destroy(); res(); }, 1000);
    c.on('close', () => { clearTimeout(guard); res(); });
    c.on('error', () => { clearTimeout(guard); res(); });
    c.write('CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com:443\r\n\r\n');
  });
  // The readiness probes can log their own ENOENT lines first, so look for this request's line among them.
  const missingLine = /jail-net: connect failed (daily-cloudcode-pa\.googleapis\.com:443|\S*proxy\.sock) \(ENOENT\) after \d+ms/;
  assert.match(await waitForStderr(getStderr, [missingLine]), missingLine);

  // 2) Real hanging (accept-but-never-reply) unix socket -> BOTH non-preface (proxyPort) and preface (loopPort) time out and log.
  const hungSockets = [];
  const hungServer = net.createServer((s) => { hungSockets.push(s); });
  await new Promise((res) => hungServer.listen(sock, res));
  t.after(() => {
    for (const s of hungSockets) s.destroy();
    hungServer.close();
  });

  // 2a) Non-preface HTTP proxy path against hanging unix socket.
  const t0 = Date.now();
  await new Promise((res, rej) => {
    const c = net.createConnection(proxyPort, '127.0.0.1');
    const guard = setTimeout(() => { c.destroy(); rej(new Error('non-preface hanging socket never timed out')); }, 1000);
    c.on('close', () => { clearTimeout(guard); res(); });
    c.on('error', () => { clearTimeout(guard); res(); });
    c.write('CONNECT hung-http.googleapis.com:443 HTTP/1.1\r\nHost: hung-http.googleapis.com:443\r\n\r\n');
  });
  assert.ok(Date.now() - t0 >= 100, 'non-preface timeout should wait ~150ms');

  // 2b) Preface loopback-port path against hanging unix socket.
  const t1 = Date.now();
  await new Promise((res, rej) => {
    const c = net.createConnection(loopPort, '127.0.0.1');
    const guard = setTimeout(() => { c.destroy(); rej(new Error('preface hanging socket never timed out')); }, 1000);
    c.on('close', () => { clearTimeout(guard); res(); });
    c.on('error', () => { clearTimeout(guard); res(); });
  });
  assert.ok(Date.now() - t1 >= 100, 'preface timeout should wait ~150ms');

  const hungHttpLine = /jail-net: connect failed hung-http\.googleapis\.com:443 \(timeout\) after \d+ms/;
  const hungPrefaceLine = new RegExp(`jail-net: connect failed 127\\.0\\.0\\.1:${loopPort} \\(timeout\\) after \\d+ms`);
  const stderr = await waitForStderr(getStderr, [hungHttpLine, hungPrefaceLine]);
  assert.match(stderr, hungHttpLine);
  assert.match(stderr, hungPrefaceLine);

  // 3) Replace hung socket with live startJailProxy: jail-net.cjs recovers and relays.
  for (const s of hungSockets) s.destroy();
  await new Promise((res) => hungServer.close(res));
  const okServer = net.createServer((s) => s.end('alive'));
  await new Promise((res) => okServer.listen(0, '127.0.0.1', res));
  const proxy = await startJailProxy({
    sock,
    allow: () => ['googleapis.com'],
    loopbackPorts: [],
    onDeny: () => {},
    connectTo: () => ({ host: '127.0.0.1', port: okServer.address().port })
  });
  t.after(() => { proxy.close(); okServer.close(); });

  // The child's 150ms connect timeout also applies here, and a loaded host can exceed it on one attempt, so
  // retry until a CONNECT is relayed; the deadline only bounds that wait.
  const recoverDeadline = Date.now() + RECOVER_WAIT_MS;
  let recovered = '';
  while (!/^HTTP\/1\.[01] 200/.test(recovered) && Date.now() < recoverDeadline) {
    recovered = await new Promise((res) => {
      const c = net.createConnection(proxyPort, '127.0.0.1');
      let out = '';
      c.on('data', (d) => { out += d.toString('latin1'); });
      c.on('close', () => res(out));
      c.on('error', () => res(out));
      c.write('CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com:443\r\n\r\n');
    });
  }
  assert.match(recovered, /^HTTP\/1\.[01] 200/);
  assert.ok(recovered.includes('alive'));
});

test('jail-net.cjs names the CONNECT target in its timeout log when the upstream accepts before the request arrives', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-net-late-request-')));
  const sock = join(dir, 'proxy.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Longer than the hang tests: the request is written only after the upstream accepted, and it must arrive
  // before the timer fires for the log to be able to name it.
  const { getStderr, proxyPort } = await spawnJailNet(t, dir, sock, { JAIL_NET_CONNECT_TIMEOUT_MS: String(LATE_REQUEST_TIMEOUT_MS) });

  const hungSockets = [];
  let accepted;
  const upstreamAccepted = new Promise((res) => { accepted = res; });
  const hungServer = net.createServer((s) => { hungSockets.push(s); accepted(); });
  await new Promise((res) => hungServer.listen(sock, res));
  t.after(() => {
    for (const s of hungSockets) s.destroy();
    hungServer.close();
  });

  const c = net.createConnection(proxyPort, '127.0.0.1');
  const closed = new Promise((res) => { c.on('close', res); c.on('error', res); });
  await upstreamAccepted;
  // Give jail-net time to handle its own upstream connect first. This sets the ordering under test only:
  // with the target parsed after connect, a slower forwarder still logs the target, so the wait cannot turn this red.
  await new Promise((res) => setTimeout(res, UPSTREAM_CONNECT_SETTLE_MS));
  c.write('CONNECT late-request.googleapis.com:443 HTTP/1.1\r\nHost: late-request.googleapis.com:443\r\n\r\n');
  await closed;

  const lateLine = /jail-net: connect failed late-request\.googleapis\.com:443 \(timeout\) after \d+ms/;
  assert.match(await waitForStderr(getStderr, [lateLine]), lateLine);
});

test('work 2: jail-net.cjs non-preface path preserves an early client half-close', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-net-halfclose-')));
  const sock = join(dir, 'proxy.sock');

  // Unix server waits for EOF ('end') from jail-net before replying (proves client FIN was forwarded).
  let sawEnd = false;
  const echoOnEnd = net.createServer({ allowHalfOpen: true }, (s) => {
    let req = '';
    s.on('data', (d) => { req += d.toString('latin1'); });
    s.on('end', () => {
      sawEnd = true;
      s.end(`HTTP/1.1 200 OK\r\n\r\nseen:${req.length}`);
    });
  });
  await new Promise((res) => echoOnEnd.listen(sock, res));
  t.after(() => { echoOnEnd.close(); rmSync(dir, { recursive: true, force: true }); });

  const { proxyPort } = await spawnJailNet(t, dir, sock, { JAIL_NET_CONNECT_TIMEOUT_MS: '1000' });

  const reply = await new Promise((res, rej) => {
    const c = net.createConnection(proxyPort, '127.0.0.1');
    let out = '';
    const guard = setTimeout(() => { c.destroy(); rej(new Error('half-close request hung (FIN lost)')); }, 1000);
    c.on('data', (d) => { out += d.toString('latin1'); });
    c.on('end', () => { clearTimeout(guard); res(out); });
    c.on('error', (e) => { clearTimeout(guard); rej(e); });
    // Half-close immediately on connect (before or during jail-net's unix connect).
    c.end('GET http://example.test/ping HTTP/1.1\r\nHost: example.test\r\n\r\n');
  });
  assert.equal(sawEnd, true, 'upstream unix socket must receive client half-close');
  assert.match(reply, /HTTP\/1\.1 200 OK\r\n\r\nseen:\d+/);
});

test('work 3: probeJailProxy checks proxy liveness without dialing upstream, and explicit CONNECT probes handle 200/403/502/504/hang', async (t) => {
  assert.equal(typeof jailProxyMod.probeJailProxy, 'function');
  assert.equal(typeof jailProxyMod.engineProbeHost, 'function');
  assert.equal(jailProxyMod.engineProbeHost('antigravity'), 'daily-cloudcode-pa.googleapis.com');
  assert.equal(jailProxyMod.engineProbeHost('claude'), 'api.anthropic.com');
  assert.equal(jailProxyMod.engineProbeHost('codex'), 'api.openai.com');
  assert.equal(jailProxyMod.engineProbeHost(undefined), undefined);

  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-proxy-probe-')));
  const sock = join(dir, 'proxy.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) Missing socket -> unreachable.
  const dead = await jailProxyMod.probeJailProxy(sock, undefined, { timeoutMs: 200 });
  assert.equal(dead.ok, false);
  assert.equal(dead.unreachable, true);

  // 2) Self-liveness probe (no host) never dials upstream (succeeds immediately even when dial() hangs).
  let dialCalls = 0;
  const denied = [];
  const proxyLocal = await startJailProxy({
    sock,
    allow: () => ['googleapis.com'],
    loopbackPorts: [],
    onDeny: (host) => denied.push(host),
    connectTimeoutMs: 120,
    connectTo: () => ({ host: '127.0.0.1', port: 9 }),
    dial: () => { dialCalls++; return realHangingNetSocket(); }
  });
  t.after(() => proxyLocal.close());

  const selfOk = await jailProxyMod.probeJailProxy(sock, undefined, { timeoutMs: 500 });
  assert.equal(selfOk.ok, true, 'self-liveness probe must return ok: true');
  assert.equal(dialCalls, 0, 'self-liveness probe must NOT open any upstream connection');
  assert.equal(denied.length, 0);

  // 3) Explicit CONNECT probe to a denied host -> 403, unreachable: false, onDeny called.
  const forbidden = await jailProxyMod.probeJailProxy(sock, 'denied.example.com', { timeoutMs: 500 });
  assert.equal(forbidden.ok, false);
  assert.match(forbidden.reason, /403/);
  assert.equal(forbidden.unreachable, false, '403 from a live proxy must not be treated as unreachable');
  assert.deepEqual(denied, ['denied.example.com']);

  // 4) Explicit CONNECT probe with hanging upstream -> 504 before probe timeout (unreachable: false).
  assert.ok(
    jailProxyMod.DEFAULT_CONNECT_PROBE_TIMEOUT_MS > jailProxyMod.DEFAULT_CONNECT_TIMEOUT_MS,
    `DEFAULT_CONNECT_PROBE_TIMEOUT_MS (${jailProxyMod.DEFAULT_CONNECT_PROBE_TIMEOUT_MS}) must exceed DEFAULT_CONNECT_TIMEOUT_MS (${jailProxyMod.DEFAULT_CONNECT_TIMEOUT_MS})`
  );
  const hungUp = await jailProxyMod.probeJailProxy(sock, 'daily-cloudcode-pa.googleapis.com');
  assert.equal(hungUp.ok, false);
  assert.match(hungUp.reason, /504/);
  assert.equal(hungUp.unreachable, false);

  // 5) Explicit CONNECT probe with upstream refused -> 502, unreachable: false.
  proxyLocal.close();
  const closedPort = await freePort();
  const proxyBad = await startJailProxy({
    sock,
    allow: () => ['googleapis.com'],
    loopbackPorts: [],
    onDeny: () => {},
    connectTo: () => ({ host: '127.0.0.1', port: closedPort })
  });
  t.after(() => proxyBad.close());
  const bad = await jailProxyMod.probeJailProxy(sock, 'daily-cloudcode-pa.googleapis.com', { timeoutMs: 500 });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /502/);
  assert.equal(bad.unreachable, false);

  // 6) Hanging (accept-but-silent) unix socket -> unreachable: true on timeout.
  proxyBad.close();
  const silentClients = [];
  const silentSock = net.createServer((s) => { silentClients.push(s); });
  await new Promise((res) => silentSock.listen(sock, res));
  t.after(() => { for (const s of silentClients) s.destroy(); silentSock.close(); });

  const silent = await jailProxyMod.probeJailProxy(sock, undefined, { timeoutMs: 120 });
  assert.equal(silent.ok, false);
  assert.equal(silent.reason, 'timeout');
  assert.equal(silent.unreachable, true);
});

test('work 3: JailProxyRegistry preserves entry on failed restart and never unlinks a successor PTY shared sock on late close', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-proxy-reg-')));
  const sock = join(dir, 'proxy.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const registry = new jailProxyMod.JailProxyRegistry();
  const cfg1 = { ptyId: 'pty-1', sock, provider: 'antigravity', netDir: dir, loopbackPorts: [], localOnly: false };
  const cfg2 = { ptyId: 'pty-2', sock, provider: 'antigravity', netDir: dir, loopbackPorts: [], localOnly: false };
  const openReal = (c) => startJailProxy({ sock: c.sock, allow: () => ['googleapis.com'], loopbackPorts: [], onDeny: () => {} });

  // Initial start fails -> no dangling entry.
  const initErr = await registry.start('a1', cfg1, async () => { throw new Error('EACCES'); });
  assert.match(initErr, /EACCES/);
  assert.equal(registry.get('a1'), undefined);

  // Start PTY-1 -> registered.
  assert.equal(await registry.start('a1', cfg1, openReal), null);
  assert.ok(registry.get('a1')?.proxy);

  // Restart fails -> entry KEPT with proxy: null so subsequent stalls still retry.
  const restartErr = await registry.restart('a1', async () => { throw new Error('EMFILE'); }, 'pty-1');
  assert.match(restartErr, /EMFILE/);
  assert.ok(registry.get('a1'));
  assert.equal(registry.get('a1').proxy, null);

  // Retry succeeds.
  assert.equal(await registry.restart('a1', openReal, 'pty-1'), null);
  assert.ok(registry.get('a1')?.proxy);

  // Late restart for PTY-1 resolves AFTER PTY-1 stopped and PTY-2 started on the SAME sock path.
  let resolveLate;
  const lateClosedOpts = [];
  const inFlightRestart = registry.restart('a1', () => new Promise((res) => {
    resolveLate = () => res({ close: (opts) => lateClosedOpts.push(opts) });
  }), 'pty-1');

  registry.stop('a1', 'pty-1');
  assert.equal(await registry.start('a1', cfg2, openReal), null);
  t.after(() => registry.stop('a1', 'pty-2'));

  resolveLate();
  const lateErr = await inFlightRestart;
  assert.match(lateErr, /owner exited/);
  assert.deepEqual(lateClosedOpts, [{ unlink: false }], 'late close must pass unlink: false when successor shares sock');
  assert.equal(registry.get('a1')?.ptyId, 'pty-2');
  assert.equal(existsSync(sock), true, 'successor PTY sock must remain on disk');
  assert.equal((await jailProxyMod.probeJailProxy(sock, undefined, { timeoutMs: 300 })).ok, true);

  // Direct inode guard in startJailProxy.close(): even a direct close() on an older proxy cannot unlink a newer proxy's sock.
  const sock2 = join(dir, 'inode.sock');
  const pOld = await startJailProxy({ sock: sock2, allow: () => [], loopbackPorts: [], onDeny: () => {} });
  const pNew = await startJailProxy({ sock: sock2, allow: () => [], loopbackPorts: [], onDeny: () => {} });
  t.after(() => pNew.close());
  pOld.close();
  assert.equal(existsSync(sock2), true, 'closing superseded proxy must not unlink replacement sock inode');
  assert.equal((await jailProxyMod.probeJailProxy(sock2, undefined, { timeoutMs: 300 })).ok, true);

  // Restart with stale expectedPtyId is refused without disturbing PTY-2.
  const staleErr = await registry.restart('a1', openReal, 'pty-1');
  assert.match(staleErr, /owner exited/);
  assert.equal(registry.get('a1')?.ptyId, 'pty-2');
});

test('work 3: real createStallNudgeHandler + StallLadder e2e restarts dead proxy without setting idleStallNudged or ladderNudges', async (t) => {
  const dir = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-proxy-e2e-')));
  const sock = join(dir, 'proxy.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const registry = new jailProxyMod.JailProxyRegistry();
  const cfg = { ptyId: 'pty-e2e', sock, provider: 'antigravity', netDir: dir, loopbackPorts: [], localOnly: false };
  const openProxy = (c) => startJailProxy({ sock: c.sock, allow: () => ['googleapis.com'], loopbackPorts: [], onDeny: () => {} });

  assert.equal(await registry.start('w1', cfg, openProxy), null);
  t.after(() => registry.stop('w1', 'pty-e2e'));

  // Kill proxy to simulate a dead proxy while worker stays registered.
  registry.get('w1').proxy.close();

  const watch = new NoProgressWatch();
  const ladder = new stallLadderMod.StallLadder({ rungMs: NO_PROGRESS_MS });
  const idleStallNudged = new Map();
  const ladderNudges = new Map();
  const events = [];
  let now = 1_000_000;

  const handler = stallLadderMod.createStallNudgeHandler({
    getProxy: (id) => registry.get(id),
    probe: (s) => jailProxyMod.probeJailProxy(s, undefined, { timeoutMs: 300 }),
    restartProxy: (id, expectedPtyId) => registry.restart(id, openProxy, expectedPtyId),
    readState: () => ({
      live: true,
      pending: { taskIds: ['c1'], messageIds: [] },
      pendingKey: 'c1',
      waitKey: 'c1|v1',
      activityAt: 100,
      workAt: 50,
      now
    }),
    recordIdleNudged: (id, key) => idleStallNudged.set(id, key),
    recordLadderNudge: (id, rec) => ladderNudges.set(id, rec),
    sendNudge: (id, reason, pending) => events.push(['nudge', id, reason, pending]),
    logProxyRestart: (id, d) => events.push(['proxy-restart', id, d])
  });

  const makeRow = () => ({
    id: 'w1',
    pending: { taskIds: ['c1'], messageIds: [] },
    activity: 100,
    live: true,
    isBoss: false,
    quotaBlocked: false,
    reason: () => 'no model activity',
    unstarted: () => [],
    act: {
      nudge: (reason) => { void handler.nudge('w1', reason); },
      restart: () => events.push(['restart']),
      release: () => events.push(['release']),
      escalate: () => events.push(['escalate'])
    }
  });

  stallLadderMod.runStallLadderBeat(watch, ladder, now, [makeRow()], { held: false });
  now += NO_PROGRESS_MS;
  stallLadderMod.runStallLadderBeat(watch, ladder, now, [makeRow()], { held: false });
  await handler.inFlightPromise('w1');

  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'proxy-restart');
  assert.equal(events[0][2].restartError, undefined);
  assert.equal(idleStallNudged.has('w1'), false, 'proxy-restart must NOT set idleStallNudged');
  assert.equal(ladderNudges.has('w1'), false, 'proxy-restart must NOT set ladderNudges');

  // Restarted proxy is now live via self-liveness probe.
  const after = await jailProxyMod.probeJailProxy(sock, undefined, { timeoutMs: 300 });
  assert.equal(after.ok, true);

  // If the worker stays silent for another rungMs, StallLadder advances to rung 2 (restart).
  now += NO_PROGRESS_MS;
  stallLadderMod.runStallLadderBeat(watch, ladder, now, [makeRow()], { held: false });
  assert.deepEqual(events[1], ['restart']);
});

test('work 3: createStallNudgeHandler guards re-entrancy and re-reads live state & PTY ownership after async probe', async () => {
  const makeHarness = () => {
    let proxy = { ptyId: 'pty-1', sock: '/tmp/s', provider: 'antigravity', localOnly: false };
    let state = {
      live: true,
      pending: { taskIds: ['c1'], messageIds: [] },
      pendingKey: 'c1',
      waitKey: 'c1|v1',
      activityAt: 100,
      workAt: 50,
      now: 1000
    };
    let probeCalls = 0;
    let restartCalls = 0;
    let resolveProbe;
    const idle = new Map();
    const ladder = new Map();
    const nudges = [];
    const restarts = [];

    const handler = stallLadderMod.createStallNudgeHandler({
      getProxy: () => proxy,
      probe: () => {
        probeCalls++;
        return new Promise((res) => { resolveProbe = res; });
      },
      restartProxy: async (_id, expectedPtyId) => {
        restartCalls++;
        return proxy && proxy.ptyId === expectedPtyId ? null : 'jail proxy owner exited';
      },
      readState: () => ({ ...state }),
      recordIdleNudged: (id, key) => idle.set(id, key),
      recordLadderNudge: (id, rec) => ladder.set(id, rec),
      sendNudge: (id, reason, pending) => nudges.push({ id, reason, pending }),
      logProxyRestart: (id, d) => restarts.push({ id, ...d })
    });

    return {
      handler,
      setProxy: (p) => { proxy = p; },
      setState: (patch) => { state = { ...state, ...patch }; },
      resolveProbe: (r) => resolveProbe(r),
      counts: () => ({ probeCalls, restartCalls }),
      idle,
      ladder,
      nudges,
      restarts
    };
  };

  // (d) Re-entrancy guard: second nudge while probe is in flight does not double-probe or double-restart.
  {
    const h = makeHarness();
    const p1 = h.handler.nudge('a1', 'no model activity');
    assert.equal(h.handler.isInFlight('a1'), true);
    const p2 = await h.handler.nudge('a1', 'no model activity');
    assert.equal(p2, 'skipped');
    assert.equal(h.counts().probeCalls, 1);
    h.resolveProbe({ ok: false, reason: 'ENOENT', durationMs: 5, unreachable: true });
    assert.equal(await p1, 'proxy-restarted');
    assert.equal(h.counts().restartCalls, 1);
    assert.equal(h.handler.isInFlight('a1'), false);
    assert.equal(h.idle.has('a1'), false);
    assert.equal(h.ladder.has('a1'), false);
  }

  // (b) Agent progressed during async probe -> skipped, no stale nudge.
  {
    const h = makeHarness();
    const p = h.handler.nudge('a1', 'no model activity');
    h.setState({ activityAt: 250, now: 2000 });
    h.resolveProbe({ ok: true, durationMs: 10 });
    assert.equal(await p, 'skipped');
    assert.equal(h.nudges.length, 0);
    assert.equal(h.idle.has('a1'), false);
  }

  // (b) Agent exited during async probe -> skipped, no stale nudge.
  {
    const h = makeHarness();
    const p = h.handler.nudge('a1', 'no model activity');
    h.setState({ live: false, now: 2000 });
    h.resolveProbe({ ok: true, durationMs: 10 });
    assert.equal(await p, 'skipped');
    assert.equal(h.nudges.length, 0);
  }

  // (b) Agent still stalled with updated pending/waitKey/now -> nudge uses FRESH state.
  {
    const h = makeHarness();
    const p = h.handler.nudge('a1', 'no model activity');
    h.setState({ pending: { taskIds: ['c2'], messageIds: ['m1'] }, pendingKey: 'c2,m1', waitKey: 'c2,m1|v2', now: 5555, workAt: 99 });
    h.resolveProbe({ ok: true, durationMs: 8 });
    assert.equal(await p, 'nudge');
    assert.equal(h.nudges.length, 1);
    assert.deepEqual(h.nudges[0].pending, { taskIds: ['c2'], messageIds: ['m1'] });
    assert.equal(h.idle.get('a1'), 'c2,m1');
    assert.deepEqual(h.ladder.get('a1'), { key: 'c2,m1|v2', at: 5555, workAt: 99 });
  }

  // (c) PTY/proxy entry replaced during async probe -> skipped, no restart under old ptyId.
  {
    const h = makeHarness();
    const p = h.handler.nudge('a1', 'no model activity');
    h.setProxy({ ptyId: 'pty-2', sock: '/tmp/s', provider: 'antigravity', localOnly: false });
    h.resolveProbe({ ok: false, reason: 'ENOENT', durationMs: 5, unreachable: true });
    assert.equal(await p, 'skipped');
    assert.equal(h.counts().restartCalls, 0);
    assert.equal(h.restarts.length, 0);
    assert.equal(h.nudges.length, 0);
  }
});

// Card 813: a proxy child that dies young took its proxies (and their proxy.sock listeners) with it; nothing started them again.
test('a young proxy child death reports the lost sockets and the registry restarts them on a fresh child', async (t) => {
  const { mkdtempSync: mk, rmSync: rm, writeFileSync: wf } = require('node:fs');
  const { ROOT, JailProxyHost } = require('../test-support/jail-proxy-off-main-fixture.cjs');
  const { JailProxyRegistry } = jailProxyMod;
  const dir = realpathSync(mk(join(jailFixtureRoot(), 'jail-lost-')));
  const script = join(dir, 'child.cjs');
  wf(script, `require(${JSON.stringify(join(ROOT, 'test-support/load-ts.cjs'))})('src/main/jailProxyChild.ts');\n`);
  const sock = join(dir, 'proxy.sock');
  let onLostCalls;
  const lost = new Promise((res) => { onLostCalls = res; });
  const host = new JailProxyHost({ script, now: () => 0, onLost: (socks) => onLostCalls(socks) });
  t.after(() => { host.dispose(); rm(dir, { recursive: true, force: true }); });
  const reg = new JailProxyRegistry();
  const open = (cfg) => host.startJail({ sock: cfg.sock, allow: () => ['example.com'], loopbackPorts: [], onDeny() {} });
  const cfg = { ptyId: 'p1', sock, provider: 'claude', netDir: dir, loopbackPorts: [], localOnly: false };
  assert.equal(await reg.start('w1', cfg, open), null);
  assert.equal((await jailProxyMod.probeJailProxy(sock)).ok, true);

  host.child.kill('SIGKILL');
  assert.deepEqual(await lost, [sock]);
  assert.equal((await jailProxyMod.probeJailProxy(sock)).ok, false, 'the dead child left no answering proxy.sock');

  const ids = await reg.restartBySocks([sock], (id, c) => open(c));
  assert.deepEqual(ids, ['w1']);
  assert.equal((await jailProxyMod.probeJailProxy(sock)).ok, true, 'the restarted proxy answers on the same socket');
});

// Card 813 send-back 2: a child that keeps dying young is restarted a bounded number of times, then logged and left dead.
test('consecutive young proxy child deaths are capped, logged, and leave the socket non-answering', async (t) => {
  const { mkdtempSync: mk, rmSync: rm, writeFileSync: wf } = require('node:fs');
  const { ROOT, JailProxyHost } = require('../test-support/jail-proxy-off-main-fixture.cjs');
  const { MAX_YOUNG_RESTARTS } = require('../test-support/load-ts.cjs')('src/main/jailProxyHost.ts');
  const { JailProxyRegistry } = jailProxyMod;
  const dir = realpathSync(mk(join(jailFixtureRoot(), 'jail-cap-')));
  const script = join(dir, 'child.cjs');
  wf(script, `require(${JSON.stringify(join(ROOT, 'test-support/load-ts.cjs'))})('src/main/jailProxyChild.ts');\n`);
  const sock = join(dir, 'proxy.sock');
  const rows = [];
  let lostCalls = 0;
  let settle; const capped = new Promise((res) => { settle = res; });
  let restarts = Promise.resolve();
  const reg = new JailProxyRegistry();
  const open = (cfg) => host.startJail({ sock: cfg.sock, allow: () => ['example.com'], loopbackPorts: [], onDeny() {} });
  const host = new JailProxyHost({
    script,
    now: () => 0,
    log: (row) => { rows.push(row); if (row.kind === 'jail-proxy-restart-capped') settle(); },
    onLost: (socks) => { lostCalls++; restarts = restarts.then(() => reg.restartBySocks(socks, (id, c) => open(c))); }
  });
  t.after(() => { host.dispose(); rm(dir, { recursive: true, force: true }); });
  const cfg = { ptyId: 'p1', sock, provider: 'claude', netDir: dir, loopbackPorts: [], localOnly: false };
  assert.equal(await reg.start('w1', cfg, open), null);
  for (;;) {
    const before = rows.length;
    host.child.kill('SIGKILL');
    // wait for this death's row (state, not a clock), then for any restart it triggered
    while (rows.length === before) await new Promise((r) => setImmediate(r));
    await restarts;
    if (rows.some((r) => r.kind === 'jail-proxy-restart-capped')) break;
  }
  await capped;
  assert.equal(lostCalls, MAX_YOUNG_RESTARTS, 'onLost fires at most MAX_YOUNG_RESTARTS times in a row');
  assert.equal((await jailProxyMod.probeJailProxy(sock)).ok, false, 'the entry is left non-answering');
});
