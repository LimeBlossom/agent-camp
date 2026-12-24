'use strict';
/**
 * Live check of the hive host split (card task-20261213-hive-utility-process, req 4, 5, 6), run against the BUILT app
 * (npm run build first): real Electron main, real BrowserWindow and preload, real camp-hive utilityProcess.
 *
 * The host process is frozen with SIGSTOP for 5.5 s (a hive timer that blocks, as far as main can tell). Meanwhile,
 * from the renderer through the real preload:
 *   - a main-local sync IPC (roster:readSync) and invoke (hive:hostStatus) each complete in under 200 ms (req 6);
 *   - a hive-bound call (config:get) does not answer while the host is frozen (queued), and the status says busy;
 *   - after SIGCONT the queued call answers, and the host's own StallProbe logs a heartbeat stall tagged proc 'hive'
 *     to log.jsonl (req 5, through the real install path).
 * Then SIGKILL on the host: main reports it down and starts a new one, logging hive-host-exit (req 4).
 * Finally SIGTERM on main: Camp and the host both exit.
 *
 * Linux only (headless ozone). Skips with exit 0 when the build output is missing.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { reapRunProcesses, scrubHiveEnv, RUN_MARKER_ENV } = require('../scripts/ui-screenshot');

// A whole run measured 42 s at load 54 on 32 cores (2026-12-23). The limit stays under the suite's 120 s per file,
// so a stuck run fails here, naming the stage it did not finish.
const OUTER_LIMIT_MS = 110_000;
let waitingFor = 'electron start';

const root = path.join(__dirname, '..');
if (process.platform !== 'linux') { console.log('  ok  (skipped: linux only)'); process.exit(0); }
if (!fs.existsSync(path.join(root, 'out', 'main', 'hiveHost.js'))) { console.log('  ok  (skipped: run npm run build first)'); process.exit(0); }

const electronBin = require('electron');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
// Steps that wait outside until() name themselves here, so the outer limit reports the right one.
const stage = (what) => { waitingFor = what; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function until(what, fn, ms = 60000, every = 200) {
  waitingFor = what;
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await Promise.race([fn(), sleep(Math.max(every, 5000)).then(() => { throw new Error('probe call hung'); })]);
      if (last) { console.log('  .. ' + what); return last; }
    } catch (e) { last = e; }
    await sleep(every);
  }
  throw new Error('timed out waiting for ' + what + ' (last: ' + (last instanceof Error ? last.message : JSON.stringify(last)) + ')');
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const wait = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const w = wait.get(m.id); if (w) { wait.delete(m.id); w(m); } };
  const opened = new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  return {
    opened,
    close: () => ws.close(),
    async eval(expr, timeoutMs = 30000) {
      const id = ++seq;
      const reply = new Promise((r, j) => { wait.set(id, r); setTimeout(() => j(new Error('cdp eval timeout: ' + expr.slice(0, 60))), timeoutMs); });
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
      const m = await reply;
      if (m.error) throw new Error(m.error.message);
      if (m.result.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300));
      return m.result.result.value;
    },
  };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-host-e2e-'));
  const home = path.join(tmp, 'home');
  const userData = path.join(tmp, 'userData');
  const hive = path.join(tmp, 'hive');
  for (const d of [home, userData, hive]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ harnessHome: hive, autoUpdate: false }));
  const port = await freePort();
  const env = scrubHiveEnv({ ...process.env, HOME: home, CAMP_E2E_OFFSCREEN: '1', [RUN_MARKER_ENV]: tmp });
  for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CAMP_HIVE_IN_PROCESS', 'CAMP_HIVE_HOST', 'ELECTRON_RENDERER_URL']) delete env[k];
  const child = spawn(electronBin, ['.', '--ozone-platform=headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--user-data-dir=' + userData, '--remote-debugging-port=' + port], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  let exited = null;
  child.on('exit', (code, sig) => { exited = { code, sig }; });
  let page = null;
  let hostPid = null;
  const logRows = () => { try { return fs.readFileSync(path.join(hive, 'hive', 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

  // Every process this run starts carries the marker, so orphans (standup scan, CLI probes) are killed too.
  const cleanUp = () => {
    try { page?.close(); } catch { /* closed */ }
    // A failed stage leaves Camp running, and its open handle would keep this test waiting on it.
    child.kill('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
    try { reapRunProcesses(tmp); } catch (e) { console.error(e.message); process.exitCode = 1; }
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  const fail = (message) => {
    console.error('FAIL  ' + message + '\n--- electron output (tail) ---\n' + output.slice(-4000)
      + '\n--- log.jsonl (tail) ---\n' + logRows().slice(-15).map((r) => JSON.stringify(r).slice(0, 300)).join('\n'));
    process.exitCode = 1;
  };
  const outer = setTimeout(() => {
    fail('outer limit of ' + OUTER_LIMIT_MS + ' ms: did not finish stage "' + waitingFor + '"');
    cleanUp();
    process.exit(1);
  }, OUTER_LIMIT_MS);

  try {
    const target = await until('renderer page', async () => {
      if (exited) throw new Error('electron exited early ' + JSON.stringify(exited));
      const list = await (await fetch('http://127.0.0.1:' + port + '/json', { signal: AbortSignal.timeout(3000) })).json();
      return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    });
    page = cdp(target.webSocketDebuggerUrl);
    await page.opened;
    await until('window.cth', () => page.eval('typeof window.cth === "object" && typeof window.cth.hiveHostStatus === "function"'));
    const ready = await until('host ready', async () => { const s = await page.eval('window.cth.hiveHostStatus()'); return s.state === 'ready' && s.pid ? s : null; }, 90000, 500);
    hostPid = ready.pid;
    assert.ok(alive(hostPid), 'host pid ' + hostPid + ' is alive');
    // A hive-bound call answers while the host is up.
    stage('config:get from the host');
    const cfg = await page.eval('window.cth.getConfig().then((c) => c.harnessHome)');
    assert.strictEqual(cfg, hive, 'config:get answered by the host');

    // The probe logs one row per label per window, so a startup stall on a loaded machine would swallow the
    // freeze row. Freeze only after the window of every hive stall row so far has passed.
    const windowMs = Number(/STALL_REPORT_WINDOW_MS = ([\d_]+)/.exec(fs.readFileSync(path.join(root, 'src', 'main', 'stallProbe.ts'), 'utf8'))[1].replace(/_/g, ''));
    await until('earlier hive stall rows to leave the report window', () =>
      logRows().every((r) => r.kind !== 'main-stall' || r.proc !== 'hive' || Date.now() - r.ts > windowMs), 60000, 500);

    // Freeze the host: from main's side, a hive timer blocking for 5.5 s.
    stage('IPC while the host is frozen');
    process.kill(hostPid, 'SIGSTOP');
    const frozenAt = Date.now();
    await page.eval('(window.__q = window.cth.getConfig().then(() => Date.now(), (e) => "err:" + e.message), 1)');
    await sleep(300);
    const timing = await page.eval(`(async () => {
      const t0 = performance.now(); window.cth.rosterReadSync(); const sync = performance.now() - t0;
      const t1 = performance.now(); const s = await window.cth.hiveHostStatus(); const inv = performance.now() - t1;
      return { sync, inv, state: s.state };
    })()`);
    console.log('  .. frozen host: roster:readSync ' + timing.sync.toFixed(1) + ' ms, hive:hostStatus ' + timing.inv.toFixed(1) + ' ms');
    assert.ok(timing.sync < 200, 'main-local sendSync under 200 ms while the host is blocked (' + timing.sync + ')');
    assert.ok(timing.inv < 200, 'main-local invoke under 200 ms while the host is blocked (' + timing.inv + ')');
    const pending = await page.eval('Promise.race([window.__q, new Promise((r) => setTimeout(() => r("pending"), 50))])');
    assert.strictEqual(pending, 'pending', 'the hive-bound call queues while the host is blocked');
    await sleep(Math.max(0, frozenAt + 7500 - Date.now()));
    const busy = await page.eval('window.cth.hiveHostStatus()');
    assert.strictEqual(busy.state, 'busy', 'main reports the blocked host as busy');
    process.kill(hostPid, 'SIGCONT');
    stage('queued call answer after SIGCONT');
    const answered = await page.eval('window.__q', 20000);
    assert.ok(typeof answered === 'number', 'the queued hive call answered after the host resumed: ' + answered);
    console.log('  ok  req 6: main-local IPC stays fast while the host blocks; the hive call queued and answered after');

    // req 5: the host's own StallProbe (installed by the real boot path) logged its frozen heartbeat.
    // The probe names the freeze after whatever it was timing when the host stopped, and 'heartbeat' only when that was nothing.
    const hiveStall = await until('hive stall row', () => logRows().find((r) => r.kind === 'main-stall' && r.proc === 'hive' && r.ts >= frozenAt && r.ms >= 4000), 20000, 500);
    console.log('  ok  req 5: hive host StallProbe row proc=hive ' + hiveStall.what + ' ' + hiveStall.ms + ' ms');

    // req 4: kill the host; main shows it down, restarts it and logs the exit.
    const t0 = Date.now();
    process.kill(hostPid, 'SIGKILL');
    await until('host down', async () => (await page.eval('window.cth.hiveHostStatus()')).state !== 'ready', 10000, 100);
    const again = await until('host restarted', async () => { const s = await page.eval('window.cth.hiveHostStatus()'); return s.state === 'ready' && s.pid !== hostPid ? s : null; }, 60000, 300);
    const exitRow = logRows().find((r) => r.kind === 'hive-host-exit' && r.ts >= t0);
    assert.ok(exitRow, 'hive-host-exit logged: ' + JSON.stringify(logRows().filter((r) => String(r.kind).startsWith('hive-host')).slice(-5)));
    hostPid = again.pid;
    console.log('  ok  req 4: host killed, reported down, restarted as pid ' + hostPid);

    // Quit: SIGTERM to main takes the host down with it.
    page.close(); page = null;
    child.kill('SIGTERM');
    await until('camp exit', () => exited, 30000, 200);
    await until('host exit', () => !alive(hostPid), 10000, 200);
    console.log('  ok  SIGTERM: Camp and the hive host exited (' + JSON.stringify(exited) + ')');
  } catch (e) {
    fail(e.message);
  } finally {
    clearTimeout(outer);
    cleanUp();
  }
})();
