'use strict';

// tools/run-suite.cjs fails a test file that leaves a process running, and kills it. The process may have detached into
// its own session, so it is found by the CAMP_TEST_RUN tag it inherited, not by its parentage or process group.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');

const RUNNER = path.join(__dirname, '..', 'tools', 'run-suite.cjs');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A throwaway test file whose single test starts a detached grandchild (own session, stdio ignored) and records its pid. */
function leakyFixture(t, { hang }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-guard-'));
  t.after(() => rmTree(dir));
  const pidFile = path.join(dir, 'grandchild.pid');
  const marker = `orphan-guard-grandchild-${process.pid}-${Date.now()}`;
  const file = path.join(dir, 'leaky.test.cjs');
  fs.writeFileSync(file, `
const test = require('node:test');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
test('starts a detached grandchild and walks away', () => {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', ${JSON.stringify(marker)}], { detached: true, stdio: 'ignore' });
  c.unref();
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  ${hang ? 'setInterval(() => {}, 1000); return new Promise(() => {});' : ''}
});
`);
  return { dir, file, pidFile, marker };
}

async function run(t, opts, env = {}) {
  const fx = leakyFixture(t, opts);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-guard-run-'));
  t.after(() => rmTree(tmp));
  let pid = 0;
  t.after(() => { if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
  const r = spawnSync(process.execPath, [RUNNER, fx.file], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, NODE_TEST_CONTEXT: undefined, ...env }, timeout: 120_000 });
  pid = Number(fs.readFileSync(fx.pidFile, 'utf8'));
  return { fx, r, pid, out: r.stdout + r.stderr };
}

test('a file that leaves a detached grandchild fails, names its pid and command, and the grandchild is killed', async (t) => {
  const { fx, r, pid, out } = await run(t, { hang: false });
  assert.notEqual(r.status, 0, out);
  assert.match(out, /FAILED: leaky\.test\.cjs left 1 process\(es\) running after the run/);
  assert.ok(out.includes(`pid ${pid}:`), out);
  assert.ok(out.includes(fx.marker), out);
  await sleep(200);
  assert.equal(alive(pid), false, 'the grandchild is gone');
});

test('a file killed by the suite timeout never runs its own check, and the runner still finds and kills what it left', async (t) => {
  const { r, pid, out } = await run(t, { hang: true }, { CAMP_SUITE_TIMEOUT_SEC: '3' });
  assert.equal(r.status, 124, out);
  assert.match(out, /FAILED: leaky\.test\.cjs left 1 process\(es\) running after the run/);
  assert.ok(out.includes(`pid ${pid}:`), out);
  await sleep(200);
  assert.equal(alive(pid), false, 'the grandchild is gone');
});

test('a file that cleans up after itself passes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-guard-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'tidy.test.cjs');
  fs.writeFileSync(file, `
const test = require('node:test');
const { spawn } = require('node:child_process');
test('starts a child and waits for it', async () => {
  const c = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((r) => c.once('exit', r));
});
`);
  const r = spawnSync(process.execPath, [RUNNER, file], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir, NODE_TEST_CONTEXT: undefined }, timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a grandchild started with a scrubbed environment (no tag, not detached) is still found by its session, reported and killed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-guard-'));
  t.after(() => rmTree(dir));
  const pidFile = path.join(dir, 'grandchild.pid');
  const marker = `orphan-guard-scrubbed-${process.pid}-${Date.now()}`;
  const file = path.join(dir, 'scrubbed.test.cjs');
  fs.writeFileSync(file, `
const test = require('node:test');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
test('starts a grandchild with env {} and walks away', () => {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', ${JSON.stringify(marker)}], { env: {}, stdio: 'ignore' });
  c.unref();
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
});
`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-guard-run-'));
  t.after(() => rmTree(tmp));
  let pid = 0;
  t.after(() => { if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
  const r = spawnSync(process.execPath, [RUNNER, file], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, NODE_TEST_CONTEXT: undefined }, timeout: 120_000 });
  pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const out = r.stdout + r.stderr;
  assert.notEqual(r.status, 0, out);
  assert.match(out, /FAILED: .*left 1 process\(es\) running after the run/);
  assert.ok(out.includes(`pid ${pid}:`), out);
  assert.ok(out.includes(marker), out);
  await sleep(200);
  assert.equal(alive(pid), false, 'the grandchild is gone');
});
