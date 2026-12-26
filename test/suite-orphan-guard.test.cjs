'use strict';

// tools/run-suite.cjs fails a test file that leaves a process running, and kills it. The process may have detached into
// its own session, so it is found by the CAMP_TEST_RUN tag it inherited, not by its parentage or process group.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const guard = require('../test-support/orphan-guard.cjs');
const { until } = require('../test-support/wait.cjs');

const RUNNER = path.join(__dirname, '..', 'tools', 'run-suite.cjs');
// A zombie is dead, as the guard itself counts it; kill(pid, 0) would call it alive until init reaps it.
const running = (pid) => {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    return !'ZX'.includes(stat[stat.lastIndexOf(')') + 2]);
  } catch { return false; }
};

/** A throwaway test file whose single test starts a detached grandchild (own session, stdio ignored) and records its pid. */
function leakyFixture(t, { hang, pidDelayMs = 0 }) {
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
  const record = () => fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  ${pidDelayMs ? `setTimeout(record, ${pidDelayMs});` : 'record();'}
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
  const r = spawnSync(process.execPath, [RUNNER, fx.file], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, NODE_TEST_CONTEXT: undefined, ...(opts.hang && { CAMP_SUITE_BOUND_START_FILE: fx.pidFile }), ...env }, timeout: 120_000 });
  pid = Number(fs.readFileSync(fx.pidFile, 'utf8'));
  return { fx, r, pid, out: r.stdout + r.stderr };
}

test('a file that leaves a detached grandchild fails, names its pid and command, and the grandchild is killed', async (t) => {
  const { fx, r, pid, out } = await run(t, { hang: false });
  assert.notEqual(r.status, 0, out);
  assert.match(out, /FAILED: leaky\.test\.cjs left 1 process\(es\) running after the run/);
  assert.ok(out.includes(`pid ${pid}:`), out);
  assert.ok(out.includes(fx.marker), out);
  assert.equal(running(pid), false, 'the grandchild is gone');
});

test('a file killed by the suite timeout never runs its own check, and the runner still finds and kills what it left', async (t) => {
  const { r, pid, out } = await run(t, { hang: true }, { CAMP_SUITE_TIMEOUT_SEC: '3' });
  assert.equal(r.status, 124, out);
  assert.match(out, /FAILED: leaky\.test\.cjs left 1 process\(es\) running after the run/);
  assert.ok(out.includes(`pid ${pid}:`), out);
  assert.equal(running(pid), false, 'the grandchild is gone');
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
  assert.equal(running(pid), false, 'the grandchild is gone');
});

test('a suite bound does not start before the fixture has written its pid file', async (t) => {
  // The write lands after the bound would have fired had it counted from the runner's start.
  const { r, pid, out } = await run(t, { hang: true, pidDelayMs: 2000 }, { CAMP_SUITE_TIMEOUT_SEC: '1' });
  assert.notEqual(r.status, 0, out);
  assert.match(out, /FAILED: .*left 1 process\(es\) running after the run/);
  assert.equal(running(pid), false, 'the grandchild is gone');
});

/** A tagged child of this test, in its own session so only the tag finds it, with a `match` no other process satisfies. */
async function taggedChild(t) {
  const tag = `orphan-guard-reap/${process.pid}#${Math.random().toString(36).slice(2)}`;
  const match = (found) => found === tag;
  const kill = process.kill.bind(process);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', env: { ...process.env, [guard.TAG_VAR]: tag } });
  t.after(() => { try { kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
  await until(() => guard.leftBehind(match, null).some((p) => p.pid === child.pid));
  return { pid: child.pid, match, kill };
}

/** process.kill, except that the first signal to each of the child's targets (itself, its group) does nothing. */
function dropFirstSignal(t, child, onDrop = () => {}) {
  const dropped = new Set();
  t.mock.method(process, 'kill', (target, signal) => {
    if (Math.abs(target) !== child.pid || dropped.has(target)) return child.kill(target, signal);
    dropped.add(target);
    onDrop();
    return true;
  });
}

test('a survivor that ignored the first kill is not running when reapSurvivors returns', async (t) => {
  const child = await taggedChild(t);
  dropFirstSignal(t, child);
  guard.reapSurvivors(child.match, 0);
  assert.equal(running(child.pid), false);
});

test('a survivor that drops out of the scan while still running is not running when reapSurvivors returns', async (t) => {
  const child = await taggedChild(t);
  let signalled = false;
  dropFirstSignal(t, child, () => { signalled = true; });
  // A dying process loses its memory, and with it its environ, before it stops running.
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => (signalled && file === `/proc/${child.pid}/environ` ? '' : read(file, ...rest)));
  guard.reapSurvivors(child.match, 0);
  assert.equal(running(child.pid), false);
});

test('reapSurvivors gives up on an unkillable survivor at its ceiling and returns it', async (t) => {
  const child = await taggedChild(t);
  // A ceiling that never fires ends in a dead child and a red test, not a hang.
  const REFUSALS_BEFORE_GIVING_IN = 200;
  let refused = 0;
  t.mock.method(process, 'kill', (target, signal) => {
    if (Math.abs(target) !== child.pid || refused >= REFUSALS_BEFORE_GIVING_IN) return child.kill(target, signal);
    refused += 1;
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => (now += 1000));
  const left = guard.reapSurvivors(child.match, 0);
  assert.ok(left.some((p) => p.pid === child.pid), 'the survivor is reported');
  assert.equal(running(child.pid), true);
  assert.ok(refused > 2, `signalled again after the first round (${refused} signals)`);
});

test('reapSurvivors does not re-signal a pid that now belongs to another process', async (t) => {
  const child = await taggedChild(t);
  let signals = 0;
  t.mock.method(process, 'kill', (target, signal) => {
    if (Math.abs(target) !== child.pid) return child.kill(target, signal);
    if (target === child.pid) signals += 1;
    return true;
  });
  // Once signalled, the pid reads as an untagged process with a later start time (stat field 22).
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (signals && file === `/proc/${child.pid}/environ`) return '';
    const out = read(file, ...rest);
    if (!signals || file !== `/proc/${child.pid}/stat`) return out;
    const head = out.slice(0, out.lastIndexOf(')') + 2);
    const fields = out.slice(head.length).split(' ');
    fields[19] = String(Number(fields[19]) + 1);
    return head + fields.join(' ');
  });
  guard.reapSurvivors(child.match, 0);
  assert.equal(signals, 1);
});
