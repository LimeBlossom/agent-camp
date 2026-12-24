'use strict';

// Camp picks its own temp root at process start, so a launch path that skips the launcher's TMPDIR still keeps
// merge suites off a root-disk /tmp.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { chooseCampTmpRoot, applyCampTmpRoot } = loadTs('src/main/campTmpRoot.ts');
const base = { env: {}, platform: 'linux', home: '/home/u', currentTmp: '/tmp' };

test('a Linux Camp on /tmp moves to ~/.cache/camp-tmp', () => {
  assert.equal(chooseCampTmpRoot(base), '/home/u/.cache/camp-tmp');
  assert.equal(chooseCampTmpRoot({ ...base, currentTmp: '/var/tmp' }), '/home/u/.cache/camp-tmp');
});

test('CAMP_TMPDIR wins, a TMPDIR already off /tmp is kept, other platforms are left alone', () => {
  assert.equal(chooseCampTmpRoot({ ...base, env: { CAMP_TMPDIR: '/fast/t' } }), '/fast/t');
  assert.equal(chooseCampTmpRoot({ ...base, currentTmp: '/home/u/.cache/camp-tmp' }), null);
  assert.equal(chooseCampTmpRoot({ ...base, platform: 'darwin' }), null);
});

// A worker's sandbox mounts ~/.cache read-only. mkdir -p succeeds on the existing folder, so Camp used to point
// TMPDIR at it, Chromium could not create shared memory, and Electron died on start (SIGTRAP).
test('a temp root that exists but cannot be written is not used', { skip: process.platform !== 'linux' || process.getuid() === 0 }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-tmp-root-ro-'));
  const root = path.join(home, '.cache', 'camp-tmp');
  fs.mkdirSync(root, { recursive: true });
  fs.chmodSync(root, 0o500);
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, CAMP_TMPDIR: process.env.CAMP_TMPDIR };
  const error = t.mock.method(console, 'error', () => {});
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.chmodSync(root, 0o700);
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.TMPDIR = '/tmp';
  delete process.env.CAMP_TMPDIR;

  applyCampTmpRoot();

  assert.equal(process.env.TMPDIR, '/tmp');
  assert.match(String(error.mock.calls[0]?.arguments[0]), /could not use/);
});

test('every Camp process entry imports campTmpRoot before anything else', () => {
  for (const entry of ['src/main/index.ts', 'src/main/hiveHost.ts']) {
    const src = fs.readFileSync(path.join(__dirname, '..', entry), 'utf8');
    const first = src.split('\n').find((l) => /^import\b/.test(l));
    assert.equal(first, "import './campTmpRoot';", entry);
  }
});
