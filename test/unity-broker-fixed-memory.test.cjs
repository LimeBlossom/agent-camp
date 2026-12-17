'use strict';
// Stays real-disk and real-process: it scans the real test/ directory and runs nested node test processes to prove broker tests ignore host memory.
// No Camp test's result may depend on this host's free memory. UnityBroker's start gate reads /proc/meminfo and
// /proc/pressure/memory unless its deps supply readMeminfo and readMemoryPressure, and this box sits near the 8 GB
// default, so a broker test that leaves them out flips between pass and "memory is tight" from run to run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const testDir = path.join(root, 'test');
const LOW_HOST_MEMORY = path.join(root, 'test-support', 'low-host-memory.cjs');
const FIXED_MEMORY_HELPER = 'test-support/unity-broker-mem.cjs';
// These files test the gate itself and inject their own readings per test.
const OWN_READINGS = new Set(['unity-memory-gate.test.cjs', 'unity-run-cap.test.cjs', 'merge-preflight-release-compile.test.cjs']);
const CONCURRENCY = 4;
const CHILD_TIMEOUT_MS = 300000;

// Source with string literals and line comments blanked, so a file that only quotes the constructor (to slice
// index.ts, say) is not taken for one that builds a broker.
function codeOnly(src) {
  return src
    .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, (s) => s[0] + ' '.repeat(s.length - 2) + s[s.length - 1])
    .replace(/\/\/.*$/gm, '');
}

const CONSTRUCT = /\bnew\s+UnityBroker\s*\(/g;

function brokerTestFiles() {
  return fs.readdirSync(testDir).filter((f) => f.endsWith('.cjs')).sort().filter((f) => {
    const code = codeOnly(fs.readFileSync(path.join(testDir, f), 'utf8'));
    CONSTRUCT.lastIndex = 0;
    return CONSTRUCT.test(code);
  });
}

test('the scan finds the broker test files and skips one that only quotes the constructor', () => {
  const files = brokerTestFiles();
  assert.ok(files.includes('unity-broker.test.cjs'), files.join(', '));
  assert.ok(files.includes('unity-memory-gate.test.cjs'), files.join(', '));
  assert.ok(!files.includes('progress-inform-wake.test.cjs'), 'progress-inform-wake only slices index.ts text');
  assert.ok(!files.includes(path.basename(__filename)), 'this guard builds no broker');
});

// A per-test node:test timeout is a wall-clock budget, and these tests spend it on synchronous git and spawn setup,
// so under the gate's load a healthy test blew it (the 15 s release-compile cases took 0.2 s alone). Hang protection
// is the runner's own bound (this file's CHILD_TIMEOUT_MS here, the gate's suite timeout there), not a per-test clock.
test('no broker test file puts a wall-clock timeout on its node:test cases', () => {
  const offenders = [];
  for (const f of brokerTestFiles()) {
    const code = codeOnly(fs.readFileSync(path.join(testDir, f), 'utf8'));
    for (const m of code.matchAll(/\b(?:linuxOnly|opts|options)\s*=\s*\{[^}]*\btimeout\s*:\s*[\d_]+/g)) offenders.push(`${f}: ${m[0]}`);
  }
  assert.deepEqual(offenders, []);
});

test('every test that builds a UnityBroker gives it a fixed memory reading', () => {
  const offenders = [];
  for (const f of brokerTestFiles()) {
    const src = fs.readFileSync(path.join(testDir, f), 'utf8');
    if (OWN_READINGS.has(f)) {
      for (const dep of ['readMeminfo', 'readMemoryPressure']) {
        if (!src.includes(dep)) offenders.push(`${f}: tests the gate but injects no ${dep}`);
      }
      continue;
    }
    if (!src.includes(FIXED_MEMORY_HELPER.replace('test-support/', ''))) offenders.push(`${f}: does not load ${FIXED_MEMORY_HELPER}`);
    const code = codeOnly(src);
    for (const m of code.matchAll(CONSTRUCT)) {
      const after = code.slice(m.index + m[0].length).trimStart();
      if (!after.startsWith('withFixedMemory(')) {
        const line = code.slice(0, m.index).split('\n').length;
        offenders.push(`${f}:${line}: new UnityBroker(...) without withFixedMemory(...)`);
      }
    }
  }
  assert.deepEqual(offenders, [], offenders.join('\n'));
});

test('withFixedMemory keeps a test\'s own readings and fills the rest', () => {
  const { withFixedMemory } = require(path.join(root, FIXED_MEMORY_HELPER));
  const own = () => 'MemAvailable: 1 kB\n';
  const deps = withFixedMemory({ readMeminfo: own, log: () => {} });
  assert.equal(deps.readMeminfo, own);
  assert.equal(typeof deps.readMemoryPressure, 'function');
  assert.equal(typeof deps.log, 'function');
  const filled = withFixedMemory({});
  assert.match(filled.readMeminfo(), /MemAvailable:\s+\d+ kB/);
  assert.match(filled.readMemoryPressure(), /^some avg10=0\.00 /);
});

// A child started inside node --test inherits NODE_TEST_CONTEXT and then reports to this runner instead of running.
function childEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// Ids the broker fixtures use for cards, requests and agents. A fixture's paths sit under os.tmpdir(), and a wake body
// quotes its result path, so an assertion that the body does not name card c1 failed whenever mkdtemp's random suffix
// held "c1" (task-20261213021231-1481). The child's TMPDIR carries these ids on every run, so such a check fails at once.
const FIXTURE_IDS = 'c1-c2-r1-r2-a1-a2';

// The failing case's error line from the TAP block under each "not ok", so a red gate names the assertion.
function failures(tap) {
  const lines = tap.split('\n');
  const out = [];
  lines.forEach((l, i) => {
    if (!/^\s*not ok \d+ - /.test(l)) return;
    const err = lines.slice(i + 1, i + 12).find((x) => /^\s*error:/.test(x));
    out.push(l.trim() + (err ? `\n  ${err.trim()}` : ''));
  });
  return out;
}

test('the broker test files pass when the host reports almost no free memory', (t) => {
  const tmpdir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), `broker-${FIXTURE_IDS}-`));
  t.after(() => fs.rmSync(tmpdir, { recursive: true, force: true }));
  const files = brokerTestFiles().map((f) => path.join('test', f));
  const r = spawnSync(process.execPath, ['--require', path.join(root, 'test-support', 'tmp-cleanup.cjs'), '--require', LOW_HOST_MEMORY, '--test', `--test-concurrency=${CONCURRENCY}`, '--test-reporter=tap', ...files], {
    cwd: root, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: { ...childEnv(), TMPDIR: tmpdir }
  });
  const failed = failures(r.stdout || '');
  assert.ok(failed.length > 0 || /^# pass [1-9]/m.test(r.stdout || ''), `the child ran no tests\n${(r.stdout || '').slice(-2000)}`);
  assert.equal(r.status, 0, `exit ${r.status} ${r.signal || ''}\n${failed.join('\n')}\n${(r.stderr || '').slice(-2000)}`);
});
