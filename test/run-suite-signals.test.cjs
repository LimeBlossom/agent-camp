'use strict';
// The watchdog is pushed out of reach (CAMP_SUITE_WATCHDOG_POLL_MS), so only the wrapper's own handler can do the cleanup.
// SIGINT, SIGTERM and SIGHUP delivered to tools/run-suite.cjs must kill the suite group, remove the per-run tmp folder and exit 128+n.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const wrapperPath = path.join(__dirname, '..', 'tools', 'run-suite.cjs');
const WAIT_MS = 15000;
const STEP_MS = 100;
// The wrapper's detached watchdog (node -e <script> <wrapperPid> ...) is pushed out of reach here, so the test kills it itself.
function killWatchdogOf(wrapperPid) {
  for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    let argv;
    try { argv = fs.readFileSync('/proc/' + p + '/cmdline', 'utf8').split('\0'); } catch { continue; }
    if (argv[1] === '-e' && argv[3] === String(wrapperPid)) { try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ } }
  }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(pred, what) {
  for (let t = 0; t < WAIT_MS; t += STEP_MS) { if (pred()) return; await new Promise((r) => setTimeout(r, STEP_MS)); }
  assert.fail(what);
}

for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(sig + ' to the wrapper kills the suite group, removes its tmp folder and exits ' + code, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-sig-'));
    const pidFile = path.join(dir, 'pids');
    const fixture = path.join(dir, 'hang.test.cjs');
    const privateTmp = path.join(dir, 'tmp');
    const leakName = 'camp-sig-leak-' + sig;
    const leakDir = path.join(privateTmp, leakName);
    fs.mkdirSync(privateTmp);
    fs.writeFileSync(fixture, `
const test = require('node:test');
const { spawn } = require('node:child_process');
test('hangs', async () => {
  // outlives-parent: the signal to the wrapper must end it, not its parent's death.
  const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  require('node:fs').mkdirSync(${JSON.stringify(leakDir)});
  require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, process.pid + ',' + kid.pid);
  await new Promise(() => setInterval(() => {}, 1000));
});
`);
    let pids = [];
    t.after(() => { for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } fs.rmSync(dir, { recursive: true, force: true }); });
    const wrapper = spawn(process.execPath, [wrapperPath, fixture], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: privateTmp, CAMP_SUITE_WATCHDOG_POLL_MS: '600000' } });
    t.after(() => killWatchdogOf(wrapper.pid));
    let stderr = '';
    wrapper.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve) => wrapper.on('close', (c, s) => resolve({ c, s })));
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').includes(','), 'fixture never started');
    pids = fs.readFileSync(pidFile, 'utf8').split(',').map(Number);
    assert.ok(pids.every(alive));
    assert.ok(fs.readdirSync(privateTmp).some((n) => n.startsWith('camp-suite-run-')), 'per-run folder should exist while running');
    assert.ok(fs.readdirSync(privateTmp).some((n) => /^camp-suite-\d+\.tap$/.test(n)), 'TAP file should exist while running');
    wrapper.kill(sig);
    const res = await exited;
    assert.deepStrictEqual(res, { c: code, s: null });
    assert.ok(stderr.includes('note: new Camp-named entries in the real temp root') && stderr.includes(leakName), 'signal path should print the leak note: ' + stderr);
    await until(() => pids.every((p) => !alive(p)), 'test processes survived ' + sig + ': ' + pids);
    assert.deepStrictEqual(fs.readdirSync(privateTmp).filter((n) => n.startsWith('camp-suite-')), []);
  });
}
