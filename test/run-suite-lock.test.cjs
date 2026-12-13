'use strict';
// Card camp-gate-suite-load-isolation: a full tools/run-suite.cjs run takes the host suite lock the merge gate takes,
// so a worker's full suite and a gate suite never overlap. A focused run (file args) does not wait on it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { acquireSuiteLock } = loadTs('src/main/suiteLock.ts');
const root = path.join(__dirname, '..');
const SHORT_WAIT_MS = 300;
const LONG_WAIT_MS = 15000;
const STEP_MS = 50;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(pred, what) {
  for (let t = 0; t < LONG_WAIT_MS; t += STEP_MS) { if (pred()) return; await sleep(STEP_MS); }
  assert.fail(what);
}

/** A copy of the wrapper in a tree whose whole suite is one fixture file, so "no file args" is a full run of that tree. */
function tree(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-lock-'));
  t.after(() => rmTree(dir));
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.mkdirSync(path.join(dir, 'tmp'));
  fs.copyFileSync(path.join(root, 'tools', 'run-suite.cjs'), path.join(dir, 'tools', 'run-suite.cjs'));
  fs.symlinkSync(path.join(root, 'test-support'), path.join(dir, 'test-support'));
  const marks = path.join(dir, 'marks');
  fs.writeFileSync(path.join(dir, 'test', 'only.test.cjs'), body(marks));
  const lockFile = path.join(dir, 'suite.lock');
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: path.join(dir, 'tmp'), CAMP_SUITE_LOCK: lockFile };
  const start = (args = [], extraEnv = {}) => {
    const child = spawn(process.execPath, [path.join(dir, 'tools', 'run-suite.cjs'), ...args], { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = { child, out: '', code: undefined };
    child.stdout.on('data', (chunk) => { state.out += chunk; });
    child.stderr.on('data', (chunk) => { state.out += chunk; });
    child.on('close', (code) => { state.code = code; });
    return state;
  };
  return { dir, marks, lockEnv: { CAMP_SUITE_LOCK: lockFile }, start };
}
const marking = (marks) => `require('node:test')('marks', () => { require('node:fs').appendFileSync(${JSON.stringify(marks)}, 'ran\\n'); });\n`;

test('a full run waits for the host suite lock, says it is waiting, and runs once the lock is free', async (t) => {
  const f = tree(t, marking);
  const other = await acquireSuiteLock({ env: f.lockEnv });
  const run = f.start();
  t.after(() => run.child.kill('SIGKILL'));
  await until(() => /suite lock/i.test(run.out) || run.code !== undefined, 'the wrapper neither waited nor ended');
  assert.equal(run.code, undefined, 'the full run ended without waiting for the lock: ' + run.out.slice(-400));
  assert.equal(fs.existsSync(f.marks), false, 'no test ran while the lock was held elsewhere');
  other.release();
  await until(() => run.code !== undefined, 'the wrapper never ended after the lock was freed');
  assert.equal(run.code, 0, run.out.slice(-800));
  assert.equal(fs.readFileSync(f.marks, 'utf8'), 'ran\n');
  const after = await acquireSuiteLock({ env: f.lockEnv, waitMs: LONG_WAIT_MS });
  assert.equal(after.held, true, 'the wrapper freed the lock when it ended');
  after.release();
});

test('with no lock named, a full run waits on the lock under the home it was launched with, not the throwaway test home', async (t) => {
  const f = tree(t, marking);
  const home = path.join(f.dir, 'home');
  fs.mkdirSync(home);
  const homeEnv = { HOME: home };
  const other = await acquireSuiteLock({ env: homeEnv });
  assert.equal(other.held, true);
  const run = f.start([], { ...homeEnv, CAMP_SUITE_LOCK: undefined });
  t.after(() => run.child.kill('SIGKILL'));
  await until(() => /suite lock/i.test(run.out) || run.code !== undefined, 'the wrapper neither waited nor ended');
  assert.equal(run.code, undefined, 'the full run did not wait on the launch home lock: ' + run.out.slice(-400));
  other.release();
  await until(() => run.code !== undefined, 'the wrapper never ended after the lock was freed');
  assert.equal(run.code, 0, run.out.slice(-800));
});

test('a focused run with file args does not wait on the host suite lock', async (t) => {
  const f = tree(t, marking);
  const other = await acquireSuiteLock({ env: f.lockEnv });
  t.after(() => other.release());
  const run = f.start([path.join(f.dir, 'test', 'only.test.cjs')]);
  t.after(() => run.child.kill('SIGKILL'));
  await until(() => run.code !== undefined, 'the focused run never ended while the lock was held: ' + run.out.slice(-400));
  assert.equal(run.code, 0, run.out.slice(-800));
  assert.equal(fs.readFileSync(f.marks, 'utf8'), 'ran\n');
});

test('a SIGKILLed full run frees the host suite lock', async (t) => {
  const f = tree(t, (marks) => `
const fs = require('node:fs');
require('node:test')('hangs', async () => {
  fs.writeFileSync(${JSON.stringify(marks + '.part')}, String(process.pid));
  fs.renameSync(${JSON.stringify(marks + '.part')}, ${JSON.stringify(marks)});
  await new Promise(() => setInterval(() => {}, 1000));
});
`);
  const run = f.start();
  let pid = 0;
  t.after(() => { run.child.kill('SIGKILL'); if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } });
  await until(() => fs.existsSync(f.marks), 'the full run never started its suite: ' + run.out.slice(-400));
  pid = Number(fs.readFileSync(f.marks, 'utf8'));
  const blocked = await acquireSuiteLock({ env: f.lockEnv, waitMs: SHORT_WAIT_MS });
  assert.equal(blocked.held, false, 'a running full suite holds the lock');
  blocked.release();
  run.child.kill('SIGKILL');
  const freed = await acquireSuiteLock({ env: f.lockEnv, waitMs: LONG_WAIT_MS });
  assert.equal(freed.held, true);
  freed.release();
  await until(() => !alive(pid), 'the suite survived the wrapper SIGKILL');
});

for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`${sig} while a full run waits for the host suite lock exits ${code} and leaves no run folder`, async (t) => {
    const f = tree(t, marking);
    const other = await acquireSuiteLock({ env: f.lockEnv });
    t.after(() => other.release());
    const run = f.start();
    t.after(() => run.child.kill('SIGKILL'));
    await until(() => /suite lock/i.test(run.out) || run.code !== undefined, 'the wrapper neither waited nor ended');
    assert.equal(run.code, undefined, 'the full run ended without waiting: ' + run.out.slice(-400));
    run.child.kill(sig);
    await until(() => run.code !== undefined, 'the wrapper ignored ' + sig);
    assert.equal(run.code, code, run.out.slice(-400));
    assert.deepEqual(fs.readdirSync(path.join(f.dir, 'tmp')).filter((n) => n.startsWith('camp-suite-run-')), []);
    assert.equal(fs.existsSync(f.marks), false, 'no test ran');
  });
}
