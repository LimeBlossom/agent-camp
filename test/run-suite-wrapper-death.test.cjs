'use strict';
// A SIGKILLed tools/run-suite.cjs must not leave its test group running (an orphaned suite once ran for hours).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const wrapperPath = path.join(__dirname, '..', 'tools', 'run-suite.cjs');
const WAIT_MS = 15000;
const STEP_MS = 100;
const WATCHDOG_GRACE_MS = 2000;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(pred, what) {
  for (let t = 0; t < WAIT_MS; t += STEP_MS) { if (pred()) return; await new Promise((r) => setTimeout(r, STEP_MS)); }
  assert.fail(what);
}

test('SIGKILL of the wrapper kills the suite and its test processes and removes its TAP', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-death-'));
  const pidFile = path.join(dir, 'pids');
  const fixture = path.join(dir, 'hang.test.cjs');
  const privateTmp = path.join(dir, 'tmp');
  fs.mkdirSync(privateTmp);
  fs.writeFileSync(fixture, `
const test = require('node:test');
const { spawn } = require('node:child_process');
test('hangs', async () => {
  const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const fs = require('node:fs');
  fs.writeFileSync(${JSON.stringify(pidFile + '.part')}, process.pid + ',' + kid.pid);
  fs.renameSync(${JSON.stringify(pidFile + '.part')}, ${JSON.stringify(pidFile)});
  await new Promise(() => setInterval(() => {}, 1000));
});
`);
  let pids = [];
  t.after(() => { for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } fs.rmSync(dir, { recursive: true, force: true }); });
  const wrapper = spawn(process.execPath, [wrapperPath, fixture], { stdio: 'ignore', env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: privateTmp } });
  await until(() => fs.existsSync(pidFile) && /^\d+,\d+$/.test(fs.readFileSync(pidFile, 'utf8')), 'fixture never started');
  pids = fs.readFileSync(pidFile, 'utf8').split(',').map(Number);
  assert.ok(pids.every(alive));
  // The wrapper writes its TAP straight into its TMPDIR (the real tmpdir in normal use), outside the per-run folder.
  const tap = path.join(privateTmp, `camp-suite-${wrapper.pid}.tap`);
  await until(() => fs.existsSync(tap), 'wrapper never wrote its TAP: ' + tap);
  wrapper.kill('SIGKILL');
  await until(() => pids.every((p) => !alive(p)), 'test processes survived the wrapper SIGKILL: ' + pids);
  await until(() => !fs.existsSync(tap), 'wrapper TAP survived the wrapper SIGKILL: ' + tap);
});

test('a failing run keeps the TAP it prints after the wrapper exits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-fail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = path.join(dir, 'fails.test.cjs');
  const privateTmp = path.join(dir, 'tmp');
  fs.mkdirSync(privateTmp);
  fs.writeFileSync(fixture, "require('node:test')('fails', () => { throw new Error('boom'); });\n");
  const wrapper = spawn(process.execPath, [wrapperPath, fixture], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: privateTmp } });
  let stderr = '';
  wrapper.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => wrapper.on('close', r));
  assert.notStrictEqual(code, 0);
  const tap = path.join(privateTmp, `camp-suite-${wrapper.pid}.tap`);
  assert.ok(stderr.includes(`full TAP: ${tap}`), stderr);
  // Well past the watchdog's 500 ms poll, so a watchdog that deletes the TAP after a normal exit has had its chance.
  await new Promise((r) => setTimeout(r, WATCHDOG_GRACE_MS));
  assert.ok(fs.existsSync(tap), 'failing run TAP was removed after the wrapper exited: ' + tap);
});
