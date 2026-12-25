'use strict';
/**
 * Card camp-crash-leaves-old-sessions, against the BUILT app (npm run build first), a throwaway profile and a fake
 * session that ignores TERM and HUP: SIGKILL the hive host, then SIGKILL Camp's main process. Each time the old
 * session and its setsid child must be gone, before the same agent runs again.
 *
 * With a systemd user bus they must go with nothing restarted. Without one (an agent's jail) nothing can end them at
 * the crash: that part skips by name, and the start of the next Camp is checked in both cases.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { until } = require('../test-support/wait.cjs');
const { alive, endFakes } = require('../test-support/session-rig.cjs');

const root = path.join(__dirname, '..');
const built = fs.existsSync(path.join(root, 'out', 'main', 'hiveHost.js'));
const skip = process.platform !== 'linux' ? 'linux only' : !built && 'run npm run build first';
const FAKE = path.join(root, 'test-support', 'fake-session.sh');
const bus = process.platform === 'linux' && spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { stdio: 'ignore' }).status === 0;

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

function pageEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onerror = () => reject(new Error('page socket failed'));
    ws.onclose = () => reject(new Error('page socket closed'));
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id !== 1) return;
      ws.close();
      if (m.error || m.result.exceptionDetails) reject(new Error(JSON.stringify(m.error ?? m.result.exceptionDetails).slice(0, 400)));
      else resolve(m.result.result.value);
    };
  });
}

test('an agent session dies with the Camp that started it', { skip }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-dies-'));
  const dirs = Object.fromEntries(['home', 'userData', 'harness', 'work'].map((d) => [d, path.join(tmp, d)]));
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  fs.writeFileSync(path.join(dirs.userData, 'config.json'), JSON.stringify({ harnessHome: dirs.harness, autoUpdate: false }));
  const outFile = path.join(tmp, 'session');
  const seen = new Set(); let camp = null;
  t.after(async () => {
    if (camp) { try { process.kill(-camp.child.pid, 'SIGKILL'); } catch { /* gone */ } }
    for (const pid of seen) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    if (camp) await until(() => camp.dead);
    await endFakes(tmp);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20 });
  });

  async function startCamp() {
    const port = await freePort();
    const env = { ...process.env, HOME: dirs.home, CAMP_E2E_OFFSCREEN: '1', FAKE_SESSION_OUT: outFile };
    for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CAMP_HIVE_IN_PROCESS', 'CAMP_HIVE_HOST',
      'ELECTRON_RENDERER_URL', 'AGENT_ID', 'AGENT_NAME', 'AGENT_DIR', 'HIVE_ROOT', 'MD_NO_AGENT_SCOPE']) delete env[k];
    const child = spawn(require('electron'), ['.', '--ozone-platform=headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      '--user-data-dir=' + dirs.userData, '--remote-debugging-port=' + port], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { output = (output + d).slice(-4000); });
    const c = { child, hostPid: 0, dead: false };
    child.on('exit', () => { c.dead = true; });
    c.eval = async (expr) => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      return pageEval(list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl).webSocketDebuggerUrl, expr);
    };
    c.ready = (notPid) => until(async () => {
      if (c.dead) throw new Error('Camp exited early:\n' + output);
      const s = await c.eval('window.cth.hiveHostStatus()').catch(() => null);
      if (s?.state !== 'ready' || !s.pid || s.pid === notPid) return false;
      c.hostPid = s.pid; seen.add(s.pid);
      return true;
    });
    await c.ready();
    return c;
  }
  /** Starts the agent; resolves with its session once it runs. The out file names only the newest session. */
  async function startAgent(before) {
    fs.rmSync(outFile, { force: true });
    const opts = { id: 'pty-oshawott', cwd: dirs.work, command: FAKE, provider: 'claude', hive: { id: 'oshawott', name: 'Oshawott', provider: 'claude', cwd: dirs.work } };
    const res = await camp.eval(`window.cth.spawnPty(${JSON.stringify(opts)})`);
    if (before) for (const pid of before) assert.equal(alive(pid), false, 'the old session is gone when the new spawn returns');
    assert.equal(res.ok, true, JSON.stringify(res));
    await until(() => fs.existsSync(outFile));
    const pids = fs.readFileSync(outFile, 'utf8').trim().split(' ').map(Number);
    pids.forEach((p) => seen.add(p));
    assert.ok(pids.every(alive));
    return pids;
  }
  // Camp appends the log asynchronously from its own process: wait for the row, and leave out a line still being written.
  const leftoverRows = () => fs.readFileSync(path.join(dirs.harness, 'hive', 'log.jsonl'), 'utf8').split('\n').slice(0, -1).filter(Boolean)
    .map((l) => JSON.parse(l)).filter((r) => r.kind === 'session-leftover');

  camp = await startCamp();
  const first = await startAgent();
  let second = first;

  await t.test('host restart with main alive: one row with agent, pid, startedAt, ageSec before the same agent respawns', async () => {
    process.kill(camp.hostPid, 'SIGKILL');
    await camp.ready(camp.hostPid);
    second = await startAgent(first);
    await until(() => leftoverRows().length > 0);
    const [row, ...more] = leftoverRows();
    assert.equal(more.length, 0);
    assert.deepEqual([row.agent, row.pid], ['oshawott', first[0]]);
    assert.ok(Date.parse(row.startedAt) && row.ageSec >= 0, JSON.stringify(row));
  });

  await t.test('the hive host exits when Camp main is SIGKILLed', async () => {
    camp.child.kill('SIGKILL');
    await until(() => camp.dead && !alive(camp.hostPid));
  });

  await t.test('Electron, throwaway profile, nothing restarted: SIGKILL main; TERM+HUP-trapping fake and its setsid child gone', { skip: !bus && 'no systemd user bus here: the lifeline is NOT checked by this run' }, async () => {
    await until(() => !second.some(alive));
  });

  await t.test('after a crash the next Camp has ended the old session before the same agent runs again', async () => {
    camp = await startCamp();
    await startAgent(second);
    const its = () => leftoverRows().filter((r) => r.pid === second[0]);
    await until(() => its().length > 0);
    assert.equal(its().length, 1, 'one row for it');
  });
});
