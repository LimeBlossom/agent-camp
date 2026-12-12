'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { McpProbeCache, probeMcpServer, killInFlightProbes, installProbeQuitKill } = loadTs('src/main/mcpProbe.ts');

const SERVER = `
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } }) + '\\n');
    if (m.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'a' }, { name: 'b' }] } }) + '\\n');
  }
});
`;

function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

test('a server that answers tools/list passes, and is not left running', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'server.cjs');
  fs.writeFileSync(script, `${SERVER}\nrequire('fs').writeFileSync(${JSON.stringify(path.join(dir, 'pid'))}, String(process.pid));\n`);
  const r = await probeMcpServer({ command: process.execPath, args: [script] }, 5000);
  assert.deepEqual(r, { ok: true, tools: 2 });
  const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(alive(pid), false);
});

test('a missing command, an early exit and a silent server each fail with a reason', { skip: process.platform === 'win32' }, async () => {
  const missing = await probeMcpServer({ command: '/nonexistent/md-mcp-server', args: [] }, 5000);
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /spawn failed|ENOENT/);
  const exits = await probeMcpServer({ command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(3)'] }, 5000);
  assert.equal(exits.ok, false);
  assert.match(exits.reason, /exited 3 before answering: boom/);
  const silent = await probeMcpServer({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }, 300);
  assert.equal(silent.ok, false);
  assert.match(silent.reason, /no tools\/list answer within/);
});

test('the cache persists results and shares one probe between concurrent checks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mcp-probe.json');
  let calls = 0;
  const cache = new McpProbeCache(() => file, async () => { calls++; return { ok: true, tools: 1 }; });
  const spec = { command: 'x', args: ['y'] };
  await Promise.all([cache.check(spec), cache.check(spec)]);
  assert.equal(calls, 1);
  const again = new McpProbeCache(() => file, async () => { calls++; return { ok: false, reason: 'r' }; });
  assert.equal((await again.check(spec)).ok, true, 'a fresh pass on disk is reused');
  assert.equal(calls, 1);
  const stale = await again.check(spec, Date.now() + 25 * 3_600_000);
  assert.equal(stale.ok, true, 'a stale pass serves this spawn while it is re-checked');
  await new Promise((res) => setImmediate(res));
  assert.equal(calls, 2);
  assert.equal((await again.check(spec)).ok, false);
});

// A server that starts a grandchild in its own process group (as npx and uvx leave the real
// server) and never answers. Both carry PROBE_TAG in their environment.
const SILENT_WITH_GRANDCHILD = `
const { spawn } = require('node:child_process');
spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('fs').writeFileSync(process.env.STARTED_MARK, '1');
setInterval(() => {}, 1000);
`;
const TAG_GONE_WAIT_MS = 2000;

function taggedPids(tag) {
  const pids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (fs.readFileSync(path.join('/proc', entry, 'environ'), 'latin1').split('\0').includes(`PROBE_TAG=${tag}`)) pids.push(Number(entry));
    } catch { /* gone or not ours */ }
  }
  return pids;
}

async function waitTagGone(tag) {
  const deadline = Date.now() + TAG_GONE_WAIT_MS;
  while (taggedPids(tag).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  return taggedPids(tag);
}

function startTaggedProbe(t, timeoutMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-quit-'));
  const tag = path.basename(dir);
  t.after(() => {
    for (const pid of taggedPids(tag)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const script = path.join(dir, 'server.cjs');
  const started = path.join(dir, 'started');
  fs.writeFileSync(script, SILENT_WITH_GRANDCHILD);
  const result = probeMcpServer({ command: process.execPath, args: [script], env: { PROBE_TAG: tag, STARTED_MARK: started } }, timeoutMs);
  return { tag, started, result };
}

test('quitting the app kills an in-flight probe and its grandchildren', { skip: process.platform !== 'linux' }, async (t) => {
  const { tag, started, result } = startTaggedProbe(t, 30_000);
  while (!fs.existsSync(started)) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(taggedPids(tag).length >= 2, 'the server and its grandchild must be running, or the test proves nothing');
  killInFlightProbes();
  const r = await result;
  assert.equal(r.ok, false);
  assert.match(r.reason, /app quit/);
  assert.deepEqual(await waitTagGone(tag), []);
});

test('a probe the app quit is neither cached nor persisted as a failure', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-quit-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mcp-probe.json');
  let started;
  const cache = new McpProbeCache(() => file, (spec) => {
    const p = startTaggedProbe(t, 30_000);
    started = p.started;
    return p.result;
  });
  const spec = { command: 'x', args: ['quit'] };
  const checked = cache.check(spec);
  while (!started || !fs.existsSync(started)) await new Promise((r) => setTimeout(r, 20));
  killInFlightProbes();
  const r = await checked;
  assert.equal(r.ok, false);
  assert.equal(r.aborted, true);
  const onDisk = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  assert.deepEqual(onDisk, {}, 'a quit-aborted probe must not be written to the cache file');
  let calls = 0;
  const next = new McpProbeCache(() => file, async () => { calls++; return { ok: true, tools: 1 }; });
  assert.equal((await next.check(spec)).ok, true, 'the next launch probes the server again');
  assert.equal(calls, 1);
});

test('a probe that times out leaves no process carrying its tag', { skip: process.platform !== 'linux' }, async (t) => {
  const { tag, started, result } = startTaggedProbe(t, 1500);
  const r = await result;
  assert.ok(fs.existsSync(started), 'the server must have started before the timeout');
  assert.match(r.reason, /no tools\/list answer within/);
  assert.deepEqual(await waitTagGone(tag), []);
});

test('will-quit and exit both kill an in-flight probe, and exit kills before a throwing flush', { skip: process.platform !== 'linux' }, async (t) => {
  const { EventEmitter } = require('node:events');
  for (const event of ['will-quit', 'exit']) {
    const { tag, started, result } = startTaggedProbe(t, 30_000);
    while (!fs.existsSync(started)) await new Promise((r) => setTimeout(r, 20));
    const app = new EventEmitter();
    const proc = new EventEmitter();
    installProbeQuitKill(app, proc, () => { throw new Error('flush failed'); });
    try { (event === 'exit' ? proc : app).emit(event); } catch (e) { assert.equal(event, 'exit'); assert.match(e.message, /flush failed/); }
    const r = await result;
    assert.match(r.reason, /app quit/);
    assert.deepEqual(await waitTagGone(tag), []);
  }
});

test('stop() ends a probe server that is still starting', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'silent.cjs');
  const pidFile = path.join(dir, 'pid');
  fs.writeFileSync(script, "require('fs').writeFileSync(" + JSON.stringify(pidFile) + ", String(process.pid)); setInterval(() => {}, 1000);");
  const cache = new McpProbeCache(() => null);
  const pending = cache.check({ command: process.execPath, args: [script] });
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((res) => setTimeout(res, 50));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.equal(alive(pid), true);
  cache.stop();
  const r = await pending;
  assert.equal(r.ok, false);
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(alive(pid), false);
});

test('after stop() a check starts no probe and caches nothing', async () => {
  let calls = 0;
  const cache = new McpProbeCache(() => null, async () => { calls++; return { ok: false, reason: 'r' }; });
  cache.stop();
  const r = await cache.check({ command: 'x', args: ['y'] });
  assert.equal(calls, 0);
  assert.equal(r.ok, true, 'the unprobed server is kept');
});

test('a probe that stop() ends mid-run is not cached as a failure', async () => {
  let release;
  const cache = new McpProbeCache(() => null, () => new Promise((res) => { release = res; }));
  const spec = { command: 'x', args: ['y'] };
  const pending = cache.check(spec);
  cache.stop();
  release({ ok: false, reason: 'exited null before answering' });
  await pending;
  assert.equal((await cache.check(spec)).ok, true, 'no failure entry was stored');
});
