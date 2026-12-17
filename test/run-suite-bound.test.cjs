'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A nested node --test would run the spec inline when it inherits the outer runner's context.
const cleanEnv = (tmpdir) => { const e = { ...process.env, TMPDIR: tmpdir }; delete e.NODE_TEST_CONTEXT; return e; };
// The spec starts later than the bound, as under suite load: the bound must run from the spec starting, not from launch.
const SLOW_START_MS = 3000;
const runSuite = path.join(__dirname, '..', 'tools', 'run-suite.cjs');

test('run-suite kills a hanging test at the bound and leaves no orphan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-bound-'));
  const pidFile = path.join(dir, 'pid');
  const spec = path.join(dir, 'hang.test.cjs');
  fs.writeFileSync(spec, `setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); }, ${SLOW_START_MS});`);
  try {
    const r = spawnSync(process.execPath, [runSuite, spec], { env: { ...cleanEnv(dir), CAMP_SUITE_TIMEOUT_SEC: '2', CAMP_SUITE_BOUND_START_FILE: pidFile }, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 124, r.stderr);
    assert.match(r.stderr, /run-suite: killed after 2s/);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('run-suite runs the tests at background nice, never above the caller', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-nice-'));
  const out = path.join(dir, 'nice');
  const spec = path.join(dir, 'nice.test.cjs');
  fs.writeFileSync(spec, `require('node:fs').writeFileSync(${JSON.stringify(out)}, String(require('node:os').getPriority()));`);
  try {
    // No wall-clock cap: the wrapper's startup (TS module loads) is as slow as the host is loaded, and the outcome does not depend on speed.
    const r = spawnSync(process.execPath, [runSuite, spec], { env: cleanEnv(dir), encoding: 'utf8' });
    assert.equal(r.status, 0, `run-suite exited ${r.status} (${r.signal}): ${r.stdout}${r.stderr}`);
    const caller = os.getPriority();
    assert.ok(Number(fs.readFileSync(out, 'utf8')) >= Math.max(10, caller));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
